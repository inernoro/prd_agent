using System.Globalization;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.GatewayTransport;

namespace PrdAgent.Api.Services;

public sealed partial class LlmGatewayIncidentWatchdog
{
    private readonly IAdminPermissionService? _permissions;
    private DateTime _nextSpendCheckUtc;

    // 复用原有通知发布权和派送队列。前端关闭也能提醒，非权威预览不写共享通知。
    internal async Task CheckDailySpendAsync(CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        if (!_canPublishNotifications || now < _nextSpendCheckUtc) return;
        _nextSpendCheckUtc = now.AddMinutes(1);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        try
        {
            var window = GatewaySpendWindow.At(now);
            await CheckSpendDayAsync(window, window.DayUtc, timeout.Token);
            // 覆盖午夜前最后一次扫描后才写入的用量，不将昨天的费用累计到今天。
            if (now - window.DayUtc < TimeSpan.FromMinutes(10))
                await CheckSpendDayAsync(window, window.DayUtc.AddDays(-1), timeout.Token);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logger.LogWarning(ex, "模型消费提醒检查未完成，下一轮重试");
        }
    }

    private async Task CheckSpendDayAsync(GatewaySpendWindow window, DateTime dayUtc, CancellationToken ct)
    {
        var db = _gatewayDb.Database;
        var settings = db.GetCollection<BsonDocument>(GatewayDailySpendAlert.Collection);
        var f = Builders<BsonDocument>.Filter;
        var day = GatewaySpendWindow.DayKey(dayUtc);
        var end = dayUtc == window.DayUtc ? window.AsOfUtc : window.DayUtc;
        var active = f.And(f.Eq("TenantId", _internalTenantId), f.Eq("Scope", GatewayDailySpendAlert.DeliveryScope),
            f.Eq("Enabled", true),
            f.Lt("UpdatedAt", end), f.Ne("LastSentDays", day));
        var subscribers = await settings.Find(active).ToListAsync(ct);
        if (subscribers.Count == 0) return;

        var logFilter = f.And(f.Eq("TenantId", _internalTenantId), GatewaySpendWindow.BusinessRequests(),
            f.Gte("StartedAt", dayUtc), f.Lt("StartedAt", end));
        var days = await db.GetCollection<BsonDocument>(_gatewayDb.LlmRequestLogs.CollectionNamespace.CollectionName)
            .Aggregate().Match(logFilter).AppendStage<BsonDocument>(GatewaySpend.WithSpend())
            .Group<BsonDocument>(GatewaySpendWindow.DayGroup()).ToListAsync(ct);
        var total = window.Sum(days, dayUtc, dayUtc);
        foreach (var subscription in subscribers)
        {
            var target = subscription.GetValue("MapUserId", "").AsString;
            var threshold = subscription.GetValue("ThresholdUsd", 0).ToDecimal();
            var notification = BuildDailySpendNotification(_internalTenantId, target, threshold, total);
            if (notification is null || !await MayReceiveSpendAsync(subscription, target, ct)) continue;

            // 容器并发、确认、重启均不再次插入。计算期间关闭提醒或改变金额时等待下轮重读。
            var unchanged = active & f.Eq("_id", subscription["_id"]) & f.Eq("UpdatedAt", subscription["UpdatedAt"]);
            if (!await settings.Find(unchanged).AnyAsync(ct)) continue;
            if (await InsertNotificationOnceAsync(notification, ct)) _pushSignal.NotifyPending();
            await settings.UpdateOneAsync(unchanged, Builders<BsonDocument>.Update
                .PushEach("LastSentDays", new[] { day }, slice: -2),
                cancellationToken: ct);
        }
    }

    // 不能仅相信订阅时的角色。撤权、停用、主体解绑或移出租户后即停止派送。
    private async Task<bool> MayReceiveSpendAsync(BsonDocument row, string target, CancellationToken ct)
    {
        var db = _gatewayDb.Database;
        var f = Builders<BsonDocument>.Filter;
        var gatewayUser = row.GetValue("UserId", "").AsString;
        var member = row.GetValue("MembershipId", "").AsString;
        if (string.IsNullOrWhiteSpace(gatewayUser) || string.IsNullOrWhiteSpace(member)
            || row["_id"].AsString != GatewayDailySpendAlert.SubscriptionId(_internalTenantId, target)) return false;

        var membership = await db.GetCollection<BsonDocument>("llmgw_memberships").Find(f.And(
            f.Eq("_id", member), f.Eq("UserId", gatewayUser), f.Eq("TenantId", _internalTenantId), f.Eq("Status", "active"),
            f.In("Role", new[] { "owner", "admin" }))).Project(new BsonDocument("Role", 1)).FirstOrDefaultAsync(ct);
        if (membership is null) return false;
        var tenant = f.And(f.Eq("_id", _internalTenantId), f.Eq("Status", "active"), f.Eq("IsInternal", true));
        if (membership["Role"] == "owner")
            tenant &= f.Eq("OwnerAuthorityInitialized", true) & f.Eq("ActiveOwnerMembershipIds", member);
        if (!await db.GetCollection<BsonDocument>("llmgw_tenants").Find(tenant).AnyAsync(ct)
            || !await db.GetCollection<BsonDocument>("llmgw_console_users").Find(f.And(
                f.Eq("_id", gatewayUser), f.Eq("IsActive", true), f.Eq("IdentityProvider", "map"),
                f.Eq("ExternalSubjectId", "map:" + target))).AnyAsync(ct)) return false;

        if (target == "root") return true; // MAP 根账号的 SSO 主体没有 users 文档。
        if (_permissions is null) return false;
        var user = await _mapDb.Users.Find(x => x.UserId == target).FirstOrDefaultAsync(ct);
        return user is not null && LlmGatewayConsoleAccessPolicy.CanEnter(user,
            await _permissions.GetEffectivePermissionsAsync(target, false, ct));
    }

    internal static AdminNotification? BuildDailySpendNotification(
        string tenant, string target, decimal threshold, GatewaySpendTotal total)
    {
        if (string.IsNullOrWhiteSpace(target) || string.IsNullOrWhiteSpace(tenant)
            || !GatewayDailySpendAlert.Exceeded(true, threshold, total.Usd)) return null;
        var id = GatewayDailySpendAlert.ReceiptId(tenant, target, total.From);
        var amount = total.Usd!.Value.ToString("0.00######", CultureInfo.InvariantCulture);
        var otherCurrency = total.Cny is { } yuan ? $"人民币另计 {yuan:0.00####} 元。" : "";
        var incomplete = total.Unpriced > 0 ? $"另有 {total.Unpriced} 条请求待计价。" : "";
        return new AdminNotification
        {
            Id = id, Key = id, TargetUserId = target,
            Title = "模型网关当日消费已超过提醒金额",
            Message = $"北京时间 {total.From} 已统计 {amount} 美元，超过你设置的 {threshold:0.00} 美元。"
                + $"{total.UsdPriced} 条美元计价，其中 {total.UsdPriced - total.UsdReported} 条为估算。{otherCurrency}{incomplete}提醒不影响继续调用。",
            Level = "warning", Source = "gateway-alert", Section = AdminNotificationSections.Personal,
            ActionLabel = "查看消费", ActionUrl = "/", ActionKind = "llm-gateway"
        };
    }
}
