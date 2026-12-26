using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;

namespace PrdAgent.LlmGw.Governance;

public static partial class GatewayConsumptionAlertsEndpoint
{
    private const string RateReliefCollection = "llmgw_rate_reliefs";
    private const int DefaultReliefMinutes = 15;
    private const int MinReliefMinutes = 5;
    private const int MaxReliefMinutes = 1440;
    private sealed record StartRelief(string? Scope, string? AlertId, string? Reason, int? DurationMinutes = null);
    private sealed record RestoreRelief(string? Reason);

    private static FilterDefinition<BsonDocument> ActiveReliefs(string tenantId, DateTime now) =>
        Where.Eq("TenantId", tenantId) & Where.Gt("ExpiresAt", now) & Where.Eq("RestoredAt", BsonNull.Value);

    private static BsonDocument ReliefKey(string tenant, string? caller) =>
        new() { { "TenantId", tenant }, { "Caller", caller?.Trim().ToUpperInvariant() ?? "" } };

    private static async Task<IEnumerable<object>> VisibleReliefsAsync(
        IMongoDatabase database, string tenant, bool canManage, IReadOnlyList<BsonDocument> alerts,
        DateTime now, CancellationToken ct)
    {
        var slots = database.GetCollection<BsonDocument>(RateReliefCollection);
        var filter = ActiveReliefs(tenant, now);
        if (canManage)
            return (await slots.Find(filter).SortBy(row => row["ExpiresAt"]).ToListAsync(ct)).Select(RateReliefView);

        // Read-only users see coverage for blocked rows on this authorized page only.
        var blocked = alerts.Where(row => row.GetStringOrEmpty("Kind") == "blocked").ToList();
        if (blocked.Count == 0) return Array.Empty<object>();
        var keys = blocked.Where(row => row.GetStringOrEmpty("Scope") == "app-caller")
            .Select(row => ReliefKey(tenant, row.GetStringOrEmpty("AppCallerCode")))
            .Append(ReliefKey(tenant, null)).Distinct();
        var projection = Builders<BsonDocument>.Projection
            .Include("Scope").Include("AppCallerCode").Include("ExpiresAt").Exclude("_id");
        var coverage = await slots.Find(filter & Where.In("_id", keys))
            .SortBy(row => row["ExpiresAt"]).Project(projection).ToListAsync(ct);
        return coverage.Select(row => new
        {
            Scope = row.GetStringOrEmpty("Scope"),
            AppCallerCode = row.AsNullableString("AppCallerCode"),
            ExpiresAt = row.AsNullableUtcDateTime("ExpiresAt")
        });
    }

    private static async Task<IEnumerable<object>> ReadRateReliefHistoryAsync(
        IMongoDatabase database, string tenant, bool canManage, DateTime now, CancellationToken ct)
    {
        if (!canManage) return Array.Empty<object>();
        var audits = database.GetCollection<BsonDocument>("llmgw_operation_audits");
        var filter = Where.Eq("TenantId", tenant)
            & Where.Eq("TargetType", "rate_relief")
            & Where.Eq("Success", true)
            & Where.Gte("CreatedAt", now.AddDays(-30));
        var rows = await audits.Find(filter)
            .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt").Descending("_id"))
            .Limit(20)
            .ToListAsync(ct);
        return rows.Select(doc =>
        {
            var changes = doc.TryGetValue("Changes", out var chVal) && chVal.IsBsonDocument
                ? chVal.AsBsonDocument
                : new BsonDocument();
            var createdAt = doc.AsNullableUtcDateTime("CreatedAt");
            var expiresAt = changes.AsNullableUtcDateTime("ExpiresAt");
            var durationMinutes = changes.AsNullableInt("DurationMinutes")
                ?? (createdAt.HasValue && expiresAt.HasValue
                    ? Math.Max(1, (int)Math.Round((expiresAt.Value - createdAt.Value).TotalMinutes))
                    : (int?)null);
            return new
            {
                Id = doc.GetStringOrEmpty("_id"),
                ReliefId = doc.GetStringOrEmpty("TargetId"),
                Action = doc.GetStringOrEmpty("Action"),
                Scope = changes.GetStringOrEmpty("Scope"),
                AppCallerCode = changes.AsNullableString("AppCallerCode"),
                DurationMinutes = durationMinutes,
                Reason = doc.GetStringOrEmpty("Reason"),
                ActorUsername = doc.AsNullableString("ActorUsername"),
                CreatedAt = createdAt,
                ExpiresAt = expiresAt,
            };
        });
    }

    private static object RateReliefView(BsonDocument doc)
    {
        var createdAt = doc.AsNullableUtcDateTime("CreatedAt");
        var expiresAt = doc.AsNullableUtcDateTime("ExpiresAt");
        var durationMinutes = doc.AsNullableInt("DurationMinutes")
            ?? (createdAt.HasValue && expiresAt.HasValue
                ? Math.Max(1, (int)Math.Round((expiresAt.Value - createdAt.Value).TotalMinutes))
                : DefaultReliefMinutes);
        return new
        {
            Id = doc.GetStringOrEmpty("ReliefId"),
            Scope = doc.GetStringOrEmpty("Scope"),
            AppCallerCode = doc.AsNullableString("AppCallerCode"),
            DurationMinutes = durationMinutes,
            ActorUsername = doc.AsNullableString("ActorUsername"),
            Reason = doc.GetStringOrEmpty("Reason"),
            CreatedAt = createdAt,
            ExpiresAt = expiresAt
        };
    }

    private static void MapRateRelief(RouteGroupBuilder group, IMongoDatabase database,
        IMongoCollection<BsonDocument> alerts, JsonSerializerOptions options)
    {
        var slots = database.GetCollection<BsonDocument>(RateReliefCollection);
        var audits = database.GetCollection<BsonDocument>("llmgw_operation_audits");
        IResult Ok(object value) => Results.Json(ApiEnvelope<object>.Ok(value), options);
        IResult Error(string code, string message, int status) =>
            Results.Json(ApiEnvelope<object>.Fail(code, message), options, statusCode: status);
        IResult Forbidden() => Error("RATE_RELIEF_FORBIDDEN", "仅当前租户管理员可以临时调整请求频率限制。", 403);
        IResult Invalid() => Error("RATE_RELIEF_INVALID", "请核对预警、放开范围、时长（5 分钟至 24 小时）及 1 至 200 字的原因。", 400);
        IResult Inactive() => Error("RATE_RELIEF_INACTIVE", "此放开记录已到期或已恢复，请刷新预警。", 409);

        group.MapPost("/rate-relief", async (HttpContext http, StartRelief input) =>
        {
            var access = TenantAccess.GetRequired(http);
            if (!LlmGwPermissions.Allows(access.Role, LlmGwPermissions.ConfigWrite)) return Forbidden();
            var durationMinutes = input.DurationMinutes ?? DefaultReliefMinutes;
            if (input.Scope is not ("tenant" or "app-caller") || string.IsNullOrWhiteSpace(input.AlertId)
                || durationMinutes is < MinReliefMinutes or > MaxReliefMinutes
                || input.Reason?.Trim() is not { Length: > 0 and <= 200 } reason) return Invalid();

            var now = DateTime.UtcNow;
            var alert = await alerts.Find(RecentVisibleAlerts(http, now) & Where.Eq("_id", input.AlertId))
                .FirstOrDefaultAsync(http.RequestAborted);
            if (alert is null) return Error("ALERT_NOT_FOUND", "此预警已不可见，请刷新请求记录。", 404);
            var caller = input.Scope == "app-caller" ? alert.AsNullableString("AppCallerCode")?.Trim() : null;
            if (alert.GetStringOrEmpty("Kind") != "blocked" || alert.GetStringOrEmpty("Metric") is not ("" or "requests")
                || alert.GetStringOrEmpty("Origin") is not ("general" or "automatic")
                || alert.GetStringOrEmpty("Scope") is not ("tenant" or "app-caller")
                || (input.Scope == "app-caller" && (alert.GetStringOrEmpty("Scope") != "app-caller"
                    || string.IsNullOrEmpty(caller) || caller == "$tenant")))
                return Error("RATE_RELIEF_UNAVAILABLE", "请从对应范围的请求拦截预警操作。", 409);

            // One slot per tenant/caller, independent of request type and alert window.
            // A stale restore must never affect the next activation of the same slot.
            var key = ReliefKey(access.TenantId, caller);
            var doc = new BsonDocument
            {
                { "_id", key }, { "TenantId", access.TenantId }, { "ReliefId", Guid.NewGuid().ToString("N") },
                { "Scope", input.Scope }, { "AppCallerCode", BsonValue.Create(caller) ?? BsonNull.Value },
                { "AlertId", input.AlertId }, { "CreatedBy", access.UserId }, { "ActorUsername", access.Username },
                { "DurationMinutes", durationMinutes }, { "Reason", reason },
                { "CreatedAt", now }, { "ExpiresAt", now.AddMinutes(durationMinutes) }
            };
            var available = Where.Eq("_id", key) & (Where.Lte("ExpiresAt", now) | Where.Ne("RestoredAt", BsonNull.Value));
            var activated = await AuditedChange(access, doc, "rate_relief.start", reason, async () =>
            {
                try
                {
                    await slots.ReplaceOneAsync(available, doc, new ReplaceOptions { IsUpsert = true });
                    return true;
                }
                catch (MongoWriteException ex) when (ex.WriteError.Category == ServerErrorCategory.DuplicateKey)
                {
                    return false;
                }
            });
            return activated ? Ok(RateReliefView(doc)) : Error("RATE_RELIEF_ACTIVE", "相同范围已临时放开，请刷新查看剩余时间。", 409);
        });

        group.MapPost("/rate-relief/{id}/restore", async (HttpContext http, string id, RestoreRelief input) =>
        {
            var access = TenantAccess.GetRequired(http);
            if (!LlmGwPermissions.Allows(access.Role, LlmGwPermissions.ConfigWrite)) return Forbidden();
            if (input.Reason?.Trim() is not { Length: > 0 and <= 200 } reason) return Invalid();
            var filter = ActiveReliefs(access.TenantId, DateTime.UtcNow) & Where.Eq("ReliefId", id);
            var doc = await slots.Find(filter).FirstOrDefaultAsync(http.RequestAborted);
            if (doc is null) return Inactive();
            var restored = await AuditedChange(access, doc, "rate_relief.restore", reason, async () =>
                (await slots.UpdateOneAsync(filter & Where.Eq("_id", doc["_id"]),
                    Update.Set("RestoredAt", DateTime.UtcNow).Set("RestoredBy", access.UserId).Set("RestoreReason", reason)))
                .ModifiedCount == 1);
            return restored ? Ok(new { Restored = true }) : Inactive();
        });

        // Reserve a durable audit BEFORE changing enforcement. The slot also records
        // the operator and reason so an interrupted audit completion remains traceable.
        async Task<bool> AuditedChange(TenantAccessContext access, BsonDocument slot, string action, string reason, Func<Task<bool>> change)
        {
            var auditId = Guid.NewGuid().ToString("N");
            var changes = new BsonDocument
            {
                { "AlertId", slot["AlertId"] },
                { "Scope", slot["Scope"] },
                { "AppCallerCode", slot["AppCallerCode"] },
                { "ExpiresAt", slot["ExpiresAt"] },
            };
            if (slot.TryGetValue("DurationMinutes", out var dm))
                changes["DurationMinutes"] = dm;
            await audits.InsertOneAsync(new BsonDocument
            {
                { "_id", auditId }, { "TenantId", access.TenantId }, { "Action", action },
                { "TargetType", "rate_relief" }, { "TargetId", slot["ReliefId"] },
                { "TargetName", slot["AppCallerCode"].IsBsonNull ? access.TenantName : slot["AppCallerCode"] },
                { "ActorUserId", access.UserId }, { "ActorUsername", access.Username }, { "Reason", reason },
                { "Changes", changes },
                { "CreatedAt", DateTime.UtcNow }, { "State", "pending" }, { "Success", false }
            });
            var success = await change();
            await audits.UpdateOneAsync(Where.Eq("_id", auditId) & Where.Eq("TenantId", access.TenantId),
                Update.Set("Success", success).Set("State", success ? "completed" : "failed").Set("CompletedAt", DateTime.UtcNow));
            return success;
        }
    }
}
