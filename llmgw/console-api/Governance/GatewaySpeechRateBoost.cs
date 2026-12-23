using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;

namespace PrdAgent.LlmGw.Governance;

public static partial class GatewayConsumptionAlertsEndpoint
{
    private static bool CanManageSpeechRate(TenantAccessContext access, string? tenant) =>
        access.IsInternalTenant && tenant == access.TenantId && LlmGwPermissions.Allows(access.Role, LlmGwPermissions.ConfigWrite);

    private sealed record SpeechAccount(string Username, string DisplayName, string Key);
    private sealed record GrantSpeech(string Username, string Key, int Multiplier, int Minutes, string Reason);

    private static void MapSpeechRateBoost(RouteGroupBuilder group, IMongoDatabase db, IMongoDatabase map,
        string tenant, string boundary, JsonSerializerOptions json)
    {
        var users = map.GetCollection<BsonDocument>("users");
        var slots = db.GetCollection<BsonDocument>(SpeechRequestRate.Boosts);
        var audits = db.GetCollection<BsonDocument>("llmgw_operation_audits");
        IResult Ok(object data) => Results.Json(ApiEnvelope<object>.Ok(data), json);
        IResult Error(string code, string message, int status) =>
            Results.Json(ApiEnvelope<object>.Fail(code, message), json, statusCode: status);
        IResult Forbidden() => Error("SPEECH_RATE_FORBIDDEN", "仅当前内部租户的网关管理员可以调整个人语音频率。", 403);
        IResult Changed() => Error("SPEECH_RATE_CHANGED", "这项扩容已变化，请刷新后核对。", 409);

        FilterDefinition<BsonDocument> Active(DateTime at) => Where.Eq("TenantId", tenant)
            & Where.Eq("Boundary", boundary) & Where.Gt("ExpiresAt", at) & Where.Eq("RestoredAt", BsonNull.Value);

        async Task<SpeechAccount[]> Lookup(string query, CancellationToken ct)
        {
            if (query.Trim().TrimStart('@') is not { Length: > 0 and <= 100 } name) return [];
            var match = (Where.Eq("Username", name) | Where.Eq("DisplayName", name))
                & (Where.Eq("Status", 0) | Where.Eq("Status", "Active") | Where.Exists("Status", false));
            var docs = await users.Find(match).Project(Builders<BsonDocument>.Projection
                .Include("_id").Include("Username").Include("DisplayName")).Limit(8).ToListAsync(ct);
            return docs.Where(d => d["_id"].BsonType is BsonType.String or BsonType.ObjectId
                    && !string.IsNullOrWhiteSpace(d.GetStringOrEmpty("Username")))
                .Select(d => new SpeechAccount(d.GetStringOrEmpty("Username"), d.GetStringOrEmpty("DisplayName"),
                    SpeechRequestRate.UserKey(tenant, d["_id"].ToString()!))).ToArray();
        }

        // 在改动前留痕。不同管理员并发提交时只允许一个有效授权，旧页面不能结束新授权。
        async Task<bool> Audit(TenantAccessContext actor, BsonDocument item, string action, Func<Task<bool>> perform)
        {
            var id = Guid.NewGuid().ToString("N");
            await audits.InsertOneAsync(new BsonDocument
            {
                { "_id", id }, { "TenantId", tenant }, { "ActorUserId", actor.UserId }, { "ActorUsername", actor.Username },
                { "Action", action }, { "TargetType", "speech_rate" }, { "TargetId", item["GrantId"] },
                { "TargetName", item["Username"] }, { "Reason", item["Reason"] }, { "CreatedAt", DateTime.UtcNow },
                { "Changes", new BsonDocument { { "Boundary", boundary }, { "Multiplier", item["Multiplier"] },
                    { "ExpiresAt", item["ExpiresAt"] } } }, { "Success", false }, { "State", "pending" }
            });
            var ok = await perform();
            await audits.UpdateOneAsync(Where.Eq("_id", id) & Where.Eq("TenantId", tenant),
                Update.Set("Success", ok).Set("State", ok ? "completed" : "conflict"));
            return ok;
        }

        group.MapGet("/speech-rate", async (HttpContext http, string? account) =>
        {
            if (!CanManageSpeechRate(TenantAccess.GetRequired(http), tenant)) return Forbidden();
            var active = await slots.Find(Active(DateTime.UtcNow)).Sort(Builders<BsonDocument>.Sort.Ascending("ExpiresAt"))
                .ToListAsync(http.RequestAborted);
            var matches = await Lookup(account ?? "", http.RequestAborted);
            return Ok(new
            {
                Matches = matches, Active = active.Select(d => new
                {
                    Id = d.GetStringOrEmpty("GrantId"), Username = d.GetStringOrEmpty("Username"),
                    DisplayName = d.GetStringOrEmpty("DisplayName"), Multiplier = d["Multiplier"].AsInt32,
                    ExpiresAt = d["ExpiresAt"].ToUniversalTime()
                })
            });
        });
        group.MapPost("/speech-rate", async (HttpContext http, GrantSpeech input) =>
        {
            var access = TenantAccess.GetRequired(http);
            if (!CanManageSpeechRate(access, tenant)) return Forbidden();
            if (!SpeechRequestRate.ValidGrant(input.Multiplier, input.Minutes)
                || input.Reason?.Trim() is not { Length: > 0 and <= 200 } reason)
                return Error("SPEECH_RATE_INVALID", "请核对扩容倍数、有效期并填写操作原因。", 400);
            var person = (await Lookup(input.Username ?? "", http.RequestAborted))
                .SingleOrDefault(u => u.Key == input.Key && u.Username == input.Username);
            if (person == null) return Error("SPEECH_USER_CHANGED", "请重新确认使用者。", 409);
            var now = DateTime.UtcNow;
            var key = SpeechRequestRate.BoostId(tenant, boundary, person.Key);
            var item = new BsonDocument
            {
                { "_id", key }, { "TenantId", tenant }, { "Boundary", boundary }, { "GrantId", Guid.NewGuid().ToString("N") },
                { "Username", person.Username }, { "DisplayName", person.DisplayName }, { "Multiplier", input.Multiplier },
                { "ExpiresAt", now.AddMinutes(input.Minutes) }, { "CreatedAt", now }, { "RestoredAt", BsonNull.Value },
                { "Reason", reason }, { "CreatedBy", access.UserId }
            };
            var available = Where.Eq("_id", key) & (Where.Lte("ExpiresAt", now) | Where.Ne("RestoredAt", BsonNull.Value));
            var changed = await Audit(access, item, "speech_rate.start", async () =>
            {
                try
                {
                    var result = await slots.ReplaceOneAsync(available, item, new ReplaceOptions { IsUpsert = true });
                    return result.UpsertedId != null || result.ModifiedCount == 1;
                }
                catch (MongoWriteException ex) when (ex.WriteError.Category == ServerErrorCategory.DuplicateKey) { return false; }
            });
            return changed ? Ok(new { Updated = true }) : Changed();
        });
        group.MapPost("/speech-rate/{id}/restore", async (HttpContext http, string id) =>
        {
            var access = TenantAccess.GetRequired(http);
            if (!CanManageSpeechRate(access, tenant)) return Forbidden();
            var where = Active(DateTime.UtcNow) & Where.Eq("GrantId", id);
            var item = await slots.Find(where).FirstOrDefaultAsync(http.RequestAborted);
            if (item == null) return Changed();
            var changed = await Audit(access, item, "speech_rate.restore", async () =>
                (await slots.UpdateOneAsync(where & Where.Eq("_id", item["_id"]),
                    Update.Set("RestoredAt", DateTime.UtcNow).Set("RestoredBy", access.UserId))).ModifiedCount == 1);
            return changed ? Ok(new { Updated = true }) : Changed();
        });
    }
}
