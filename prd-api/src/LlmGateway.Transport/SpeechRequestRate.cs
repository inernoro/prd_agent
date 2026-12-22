using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MongoDB.Bson;

namespace PrdAgent.GatewayTransport;

/// <summary>只在可信语音任务中使用。排队预读和网关最终准入必须命中同一个人、同一个固定窗口。</summary>
public static class SpeechRequestRate
{
    public const string Scope = "speech-user";
    public const string Boosts = "llmgw_speech_rate_boosts";
    public const string Windows = "llmgw_consumption_rate_windows";
    public const string Reliefs = "llmgw_rate_reliefs";
    public static readonly int[] Seconds = [60, 3600, 86400];

    public static string UserKey(string tenant, string owner) => Hash(new[] { tenant, owner });
    public static string BoostId(string tenant, string deployment, string userKey)
        => Hash(new[] { tenant, deployment, userKey });
    private static string Hash(object value) => Convert.ToHexString(SHA256.HashData(
        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(value)))).ToLowerInvariant();

    public static DateTime Start(DateTime now, int seconds)
        => new(now.Ticks - now.Ticks % TimeSpan.FromSeconds(seconds).Ticks, DateTimeKind.Utc);

    public static string Key(string prefix, string tenant, string userKey, string origin, int seconds, DateTime start)
        => prefix + ":" + Hash(new { tenant, userKey, origin, seconds, start = start.Ticks, scope = Scope });

    // 租户级临时放开覆盖个人窗口。仅应用限流本身可读取对应应用的临时放开。
    public static BsonDocument ActiveRelief(string tenantId, string? appCaller, DateTime now)
    {
        BsonDocument Slot(string code) => new() { { "TenantId", tenantId }, { "Caller", code } };
        var keys = new BsonArray { Slot("") };
        if (!string.IsNullOrWhiteSpace(appCaller)) keys.Add(Slot(appCaller.Trim().ToUpperInvariant()));
        return new()
        {
            ["_id"] = new BsonDocument("$in", keys), ["TenantId"] = tenantId,
            ["RestoredAt"] = BsonNull.Value, ["ExpiresAt"] = new BsonDocument("$gt", now),
        };
    }

    public static bool ValidGrant(int multiplier, int minutes)
        => multiplier is 2 or 5 && minutes is 15 or 60 or 120;
    public static int Multiplier(BsonDocument? slot, DateTime now)
    {
        if (slot is null || !slot.GetValue("RestoredAt", BsonNull.Value).IsBsonNull
            || slot.GetValue("ExpiresAt", BsonNull.Value) is not BsonDateTime expires || expires.ToUniversalTime() <= now
            || slot.GetValue("Multiplier", BsonNull.Value) is not BsonInt32 factor) return 1;
        return factor.Value is 2 or 5 ? factor.Value : 1;
    }

    public static int Limit(int baseline, int multiplier)
        => (int)Math.Min(int.MaxValue, (long)baseline * (multiplier is 2 or 5 ? multiplier : 1));
}
