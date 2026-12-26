using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;

namespace PrdAgent.LlmGw.Costs;

public sealed record RequestSpend(decimal? Usd, string Source, string Reason, string? ReferenceDate, decimal? Cny = null)
{
    public static RequestSpend? Read(BsonDocument row)
    {
        if (!row.TryGetValue(GatewaySpend.Field, out var value) || value is not BsonDocument spend) return null;
        var source = spend.GetStringOrEmpty("source");
        return new(spend.AsNullableDecimal("usd"), source, spend.GetStringOrEmpty("reason"),
            source is "reference" or "reference_upper" or "channel_reference" or "speech_reference" ? GatewaySpend.RateDate : null,
            spend.AsNullableDecimal("cny"));
    }
}

public sealed record SpendAlertSettings(bool CanEdit, bool Enabled, decimal ThresholdUsd, bool PreviewOnly);
public sealed record ChangeSpendAlert(bool? Enabled, decimal? ThresholdUsd);

public static class SpendQueries
{
    public static IAggregateFluent<BsonDocument> WithAmounts(this IAggregateFluent<BsonDocument> input) =>
        input.AppendStage<BsonDocument>(GatewaySpend.WithSpend());

    public static IAggregateFluent<BsonDocument> ForSummary(this IAggregateFluent<BsonDocument> input) =>
        input.WithAmounts().AppendStage<BsonDocument>(GatewaySpend.ForCurrencySummary());

    public static async Task<List<BsonDocument>> CalendarAsync(IMongoCollection<BsonDocument> logs,
        HttpContext http, GatewaySpendWindow window)
    {
        var f = Builders<BsonDocument>.Filter;
        var filter = TenantAccess.FilterTeamScope(http, f.And(
            GatewaySpendWindow.BusinessRequests(),
            f.Nin("RequestPurpose", PrdAgent.LlmGw.KeyLoop.KeyLoopPolicy.ExcludedRequestPurposes),
            f.Gte("StartedAt", window.FromUtc),
            f.Lt("StartedAt", window.AsOfUtc)));
        return await logs.Aggregate().Match(filter).WithAmounts()
            .Group<BsonDocument>(GatewaySpendWindow.DayGroup()).ToListAsync(http.RequestAborted);
    }

    // 仅可为自己已绑定的 MAP 身份开启。受限预览凭据、测试主体、独立外租户不得借此投递。
    public static bool CanSubscribe(HttpContext http, TenantAccessContext access, string internalTenantId) =>
        access.IsInternalTenant && access.TenantId == internalTenantId
        && access.Role is LlmGwTenantRoles.Owner or LlmGwTenantRoles.Admin
        && !GwJwt.IsPreviewSession(http.User)
        && http.User.FindFirst("identity_provider")?.Value == "map"
        && !string.IsNullOrWhiteSpace(access.ExternalUserId);

    public static async Task<SpendAlertSettings> ReadSettingsAsync(IMongoDatabase db, HttpContext http, string internalTenantId, string? scope)
    {
        var access = TenantAccess.GetRequired(http);
        var preview = scope != GatewayDailySpendAlert.DeliveryScope;
        if (scope is null || !CanSubscribe(http, access, internalTenantId))
            return new(false, false, GatewayDailySpendAlert.DefaultUsd, preview);

        var filter = SubscriptionFilter(http, access, scope);
        var settings = await db.GetCollection<BsonDocument>(GatewayDailySpendAlert.Collection)
            .Find(filter).FirstOrDefaultAsync(http.RequestAborted);
        return new(true, settings?.AsNullableBool("Enabled") == true,
            settings?.AsNullableDecimal("ThresholdUsd") ?? GatewayDailySpendAlert.DefaultUsd, preview);
    }

    public static FilterDefinition<BsonDocument> SubscriptionFilter(HttpContext http, TenantAccessContext access, string scope)
    {
        var f = Builders<BsonDocument>.Filter;
        return TenantAccess.Filter(http, f.And(
            f.Eq("_id", GatewayDailySpendAlert.SubscriptionId(access.TenantId, access.ExternalUserId!, scope)), f.Eq("Scope", scope),
            f.Eq("UserId", access.UserId), f.Eq("MapUserId", access.ExternalUserId)));
    }
}
