using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Provisioning;

namespace PrdAgent.LlmGw.Mongo;

/// <summary>仅在日志读端按协议识别旧型号，原始凭证仍供计费和对账使用。</summary>
public static class LogModelIdentity
{
    private const string Legacy = "doubao-tts-1.0";
    private const string Official = "seed-tts-1.0";
    private static readonly FilterDefinitionBuilder<BsonDocument> F = Builders<BsonDocument>.Filter;
    private static readonly FilterDefinition<BsonDocument> Doubao =
        F.Eq("RequestType", "tts") & F.Eq("ExchangeTransformerType", "doubao-tts");
    // 旧日志开始时存域名，完成后存完整 URL。只认内置同步端点，不能从别名推断自定义中继。
    private static readonly string[] LayeringBases =
        [FalImageLayeringProtocol.Origin, FalImageLayeringProtocol.TargetUrl, FalImageLayeringProtocol.TargetUrl + "/"];
    private static readonly FilterDefinition<BsonDocument> Layering =
        F.Eq("RequestType", FalImageLayeringProvisioning.RequestType) &
        F.Eq("ExchangeTransformerType", FalImageLayeringProtocol.TransformerType);
    // 与 CanUseLayeringEndpoint 一致。旧格式无尝试明细时沿用主记录；有明细时端点只对应末次 send。
    private static readonly FilterDefinition<BsonDocument> LastLayeringSend =
        F.Exists("ProviderAttempts.0", false) | new BsonDocumentFilterDefinition<BsonDocument>(BsonDocument.Parse("""
        { "$expr": { "$reduce": {
            "input": { "$cond": [{ "$isArray": "$ProviderAttempts" }, "$ProviderAttempts", []] },
            "initialValue": false,
            "in": { "$cond": [
                { "$and": [
                    { "$eq": [{ "$type": "$$this" }, "object"] },
                    { "$eq": [{ "$ifNull": ["$$this.Stage", "send"] }, "send"] }
                ] },
                { "$eq": [{ "$ifNull": ["$$this.ReachedProvider", true] }, true] },
                "$$value"
            ] }
        } } }
        """));
    private static readonly FilterDefinition<BsonDocument> KnownLayering =
        Layering & F.In("ApiBase", LayeringBases) & F.Eq("Path", FalImageLayeringProtocol.Model) & LastLayeringSend;

    private static bool IsDoubao(BsonDocument row) =>
        row.AsNullableString("RequestType") == "tts" && row.AsNullableString("ExchangeTransformerType") == "doubao-tts";

    private static bool IsLayering(BsonDocument row) =>
        row.AsNullableString("RequestType") == FalImageLayeringProvisioning.RequestType &&
        row.AsNullableString("ExchangeTransformerType") == FalImageLayeringProtocol.TransformerType;

    private static bool IsSend(BsonDocument attempt) => attempt.AsNullableString("Stage") is null or "send";

    private static bool MayHaveReachedProvider(BsonDocument attempt) =>
        !attempt.TryGetValue("ReachedProvider", out var reached) || reached.IsBsonNull || reached.IsBoolean && reached.AsBoolean;

    private static bool CanUseLayeringEndpoint(BsonDocument row, BsonDocument? attempt)
    {
        if (attempt is not null && (!IsSend(attempt) || !MayHaveReachedProvider(attempt))) return false;
        if (!row.TryGetValue("ProviderAttempts", out var attempts) || !attempts.IsBsonArray || attempts.AsBsonArray.Count == 0)
            return true;
        var last = attempts.AsBsonArray.LastOrDefault(v => v.IsBsonDocument && IsSend(v.AsBsonDocument));
        // MapProviderAttempts 传入数组内的原始文档。两次发送的字段可能完全相同，不能按值相等认定是末次。
        return last is not null && MayHaveReachedProvider(last.AsBsonDocument) &&
               (attempt is null || ReferenceEquals(attempt, last));
    }

    public static string? Read(BsonDocument row, BsonDocument? attempt = null)
    {
        var model = (attempt ?? row).AsNullableString("Model");
        if (model == FalImageLayeringProvisioning.ModelId && IsLayering(row))
            return LayeringBases.Contains(row.AsNullableString("ApiBase")) &&
                   row.AsNullableString("Path") == FalImageLayeringProtocol.Model && CanUseLayeringEndpoint(row, attempt)
                ? FalImageLayeringProtocol.Model : null;
        return model == Legacy && IsDoubao(row) ? Official : model;
    }

    public static string? ReadOfferingId(BsonDocument row)
    {
        var original = row.AsNullableString("OfferingId");
        var layering = IsLayering(row);
        if ((!IsDoubao(row) && !layering) || !row.TryGetValue("ProviderAttempts", out var attempts) || !attempts.IsBsonArray)
            return original;

        // 旧记录只存首选线路。发生重试但没有末次线路凭证时，不给任何线路标注最终型号。
        var count = 0;
        BsonDocument? last = null;
        foreach (var value in attempts.AsBsonArray)
        {
            if (!value.IsBsonDocument || !IsSend(value.AsBsonDocument)) continue;
            // 首选线路即使连接失败也占一次尝试，不能把它的 OfferingId 留给已触达的备用线路。
            count++;
            if (layering && !MayHaveReachedProvider(value.AsBsonDocument)) continue;
            last = value.AsBsonDocument;
        }
        if (layering && last is null && attempts.AsBsonArray.Count > 0) return null;
        var id = last?.AsNullableString(layering ? "ProviderOfferingId" : "SpeechOfferingId");
        return id == string.Empty && layering ? null : id ?? (count > 1 ? null : original);
    }

    public static string? ForOverview(BsonDocument row)
    {
        var model = Read(row)?.Trim();
        if (!string.IsNullOrWhiteSpace(model)) return model;
        if (IsDoubao(row) || IsLayering(row)) return null;
        // 全部在本地失败时，汇总页也不能把逻辑路由当作厂商型号。
        if (row.TryGetValue("ProviderAttempts", out var attempts) && attempts.IsBsonArray &&
            attempts.AsBsonArray.Count > 0 &&
            !attempts.AsBsonArray.Any(v => v.IsBsonDocument && IsSend(v.AsBsonDocument) && MayHaveReachedProvider(v.AsBsonDocument)))
            return null;
        return row.AsNullableString("LogicalModelPublicId")?.Trim();
    }

    public static FilterDefinition<BsonDocument> Filter(string model) => model switch
    {
        Official => F.Eq("Model", Official) | (F.Eq("Model", Legacy) & Doubao),
        Legacy => F.Eq("Model", Legacy) & F.Not(Doubao),
        FalImageLayeringProtocol.Model => F.Eq("Model", model) | (F.Eq("Model", FalImageLayeringProvisioning.ModelId) & KnownLayering),
        FalImageLayeringProvisioning.ModelId => F.Eq("Model", model) & F.Not(Layering),
        _ => F.Eq("Model", model),
    };

    public static async Task<List<string>> DistinctAsync(IMongoCollection<BsonDocument> logs,
        FilterDefinition<BsonDocument> scope, CancellationToken ct)
    {
        var models = await logs.Distinct<string>("Model", scope, cancellationToken: ct).ToListAsync(ct);
        var id = Builders<BsonDocument>.Projection.Include("_id");
        // 仅旧记录尚在筛选窗口时核对协议，沿用调用方的租户、团队和时间范围。
        async Task ProjectLegacy(string legacy, string official)
        {
            if (!models.Contains(legacy)) return;
            if (!models.Contains(official) && await logs.Find(scope & Filter(official)).Project(id).AnyAsync(ct))
                models.Add(official);
            if (!await logs.Find(scope & Filter(legacy)).Project(id).AnyAsync(ct))
                models.Remove(legacy);
        }
        await ProjectLegacy(Legacy, Official);
        await ProjectLegacy(FalImageLayeringProvisioning.ModelId, FalImageLayeringProtocol.Model);
        return models;
    }
}
