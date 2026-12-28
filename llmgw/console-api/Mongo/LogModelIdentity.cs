using MongoDB.Bson;
using MongoDB.Driver;

namespace PrdAgent.LlmGw.Mongo;

/// <summary>仅在日志读端识别旧版豆包语音记录，原始凭证仍供计费和对账使用。</summary>
public static class LogModelIdentity
{
    private const string Legacy = "doubao-tts-1.0";
    private const string Official = "seed-tts-1.0";
    private static readonly FilterDefinitionBuilder<BsonDocument> F = Builders<BsonDocument>.Filter;
    private static readonly FilterDefinition<BsonDocument> Doubao =
        F.Eq("RequestType", "tts") & F.Eq("ExchangeTransformerType", "doubao-tts");

    private static bool IsDoubao(BsonDocument row) =>
        row.AsNullableString("RequestType") == "tts" && row.AsNullableString("ExchangeTransformerType") == "doubao-tts";

    public static string? Read(BsonDocument row, BsonDocument? attempt = null)
    {
        var model = (attempt ?? row).AsNullableString("Model");
        return model == Legacy && IsDoubao(row) ? Official : model;
    }

    public static string? ReadOfferingId(BsonDocument row)
    {
        var original = row.AsNullableString("OfferingId");
        if (!IsDoubao(row) || !row.TryGetValue("ProviderAttempts", out var attempts) || !attempts.IsBsonArray)
            return original;

        // 旧记录只存首选线路。发生重试但没有末次线路凭证时，不给任何线路标注最终型号。
        var count = 0;
        BsonDocument? last = null;
        foreach (var value in attempts.AsBsonArray)
        {
            if (!value.IsBsonDocument || value.AsBsonDocument.AsNullableString("Stage") is not (null or "send")) continue;
            last = value.AsBsonDocument;
            count++;
        }
        return last?.AsNullableString("SpeechOfferingId") ?? (count > 1 ? null : original);
    }

    public static string? ForOverview(BsonDocument row)
    {
        var model = Read(row)?.Trim();
        if (!string.IsNullOrWhiteSpace(model)) return model;
        return IsDoubao(row) ? null : row.AsNullableString("LogicalModelPublicId")?.Trim();
    }

    public static FilterDefinition<BsonDocument> Filter(string model) => model switch
    {
        Official => F.Eq("Model", Official) | (F.Eq("Model", Legacy) & Doubao),
        Legacy => F.Eq("Model", Legacy) & F.Not(Doubao),
        _ => F.Eq("Model", model),
    };

    public static async Task<List<string>> DistinctAsync(IMongoCollection<BsonDocument> logs,
        FilterDefinition<BsonDocument> scope, CancellationToken ct)
    {
        var models = await logs.Distinct<string>("Model", scope, cancellationToken: ct).ToListAsync(ct);
        if (!models.Contains(Legacy)) return models;

        // 仅旧记录尚在筛选窗口时核对协议，沿用调用方的租户、团队和时间范围。
        var old = scope & F.Eq("Model", Legacy);
        var id = Builders<BsonDocument>.Projection.Include("_id");
        if (!models.Contains(Official) && await logs.Find(old & Doubao).Project(id).AnyAsync(ct))
            models.Add(Official);
        if (!await logs.Find(old & F.Not(Doubao)).Project(id).AnyAsync(ct))
            models.Remove(Legacy);
        return models;
    }
}
