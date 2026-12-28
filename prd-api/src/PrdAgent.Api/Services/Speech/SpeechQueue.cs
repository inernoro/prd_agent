using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Speech;

/// <summary>预读网关自己的窗口，只决定何时轮到该用户，最终准入仍由网关原子裁决。</summary>
internal sealed record SpeechQueue(IMongoDatabase Database, string Tenant, string UserKey, string Origin,
    string? Boundary, DateTime PermitEnd)
{
    internal static async Task<SpeechQueue?> ForAsync(LlmGatewayDataContext? data, IConfiguration? config,
        string? permitId, string owner, CancellationToken ct)
    {
        if (data == null || string.IsNullOrWhiteSpace(permitId)) return null;
        var permit = await data.Database.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName)
            .Find(p => p.Id == permitId).Project(p => new { p.TenantId, p.Origin, p.SubjectUserIds, p.ExpiresAt, p.RevokedAt })
            .FirstOrDefaultAsync(ct);
        if (permit == null || !permit.SubjectUserIds.Contains(owner, StringComparer.Ordinal)) return null;
        // 已失效的许可无法重新领取。不能把它当作另一个工作进程暂时持有，反复回队。
        if (permit.RevokedAt != null || permit.ExpiresAt <= DateTime.UtcNow)
            throw new SpeechException("TASK_EXECUTION_NOT_ADMITTED", "本次配音许可已失效，请确认剩余内容后重新提交。", 409);
        return new(data.Database, permit.TenantId, SpeechRequestRate.UserKey(permit.TenantId, owner),
            permit.Origin == TaskExecutionOrigins.Interactive ? "general" : "automatic",
            GatewayDailySpendAlert.SettingsScope(config?["CDS_PROJECT_ID"], config?["CDS_PREVIEW_URL"]), permit.ExpiresAt);
    }

    internal async Task<bool> IsFinishedAsync(string permitId, string runId)
    {
        var permit = await Database.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName)
            .Find(p => p.Id == permitId && p.TenantId == Tenant).Project(p => new { p.Executions })
            .FirstOrDefaultAsync();
        return permit?.Executions.Any(e => e.RunId == runId && e.State is TaskExecutionLeaseStates.Completed
            or TaskExecutionLeaseStates.Cancelled or TaskExecutionLeaseStates.OutcomeUnknown) == true;
    }

    internal async Task<DateTime?> NextAsync(CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var keys = SpeechRequestRate.Seconds.Select(seconds => SpeechRequestRate.Key(
            "window", Tenant, UserKey, Origin, seconds, SpeechRequestRate.Start(now, seconds))).ToArray();
        var windows = await Database.GetCollection<BsonDocument>(SpeechRequestRate.Windows)
            .Find(Builders<BsonDocument>.Filter.In("_id", keys)).ToListAsync(ct);
        var until = Next(windows, now, 1);
        if (!until.HasValue) return null;
        if (Boundary != null)
        {
            var slot = await Database.GetCollection<BsonDocument>(SpeechRequestRate.Boosts)
                .Find(Builders<BsonDocument>.Filter.Eq("_id", SpeechRequestRate.BoostId(Tenant, Boundary, UserKey)))
                .FirstOrDefaultAsync(ct);
            until = Next(windows, now, SpeechRequestRate.Multiplier(slot, now));
        }
        if (until.HasValue && now >= PermitEnd)
            throw new SpeechException("TASK_EXECUTION_NOT_ADMITTED", "任务许可已到期，请确认剩余内容后重新提交。", 409);
        if (until.HasValue && await Database.GetCollection<BsonDocument>(SpeechRequestRate.Reliefs)
            .Find(SpeechRequestRate.ActiveRelief(Tenant, null, now)).AnyAsync(ct)) return null;
        return until;
    }

    internal static DateTime? Next(IEnumerable<BsonDocument> windows, DateTime now, int multiplier)
    {
        DateTime? until = null;
        foreach (var window in windows)
        {
            var baseline = window.GetValue("BaseLimit", 0).ToInt32();
            if (baseline <= 0 || window["Count"].ToInt64() < SpeechRequestRate.Limit(baseline, multiplier)) continue;
            var end = window["WindowStart"].ToUniversalTime().AddSeconds(window["WindowSeconds"].ToInt32());
            if (end > now && (until is null || end > until)) until = end;
        }
        return until;
    }

    // 可提前扩容，等候期间定期重新读取，不产生试探性的配音。
    internal static TimeSpan Pause(DateTime until) => TimeSpan.FromMilliseconds(
        Math.Clamp((until - DateTime.UtcNow).TotalMilliseconds + Random.Shared.Next(200, 700), 500, 15000));

    internal static string Stage(DateTime until, bool personal = true) =>
        $"配音排队中，预计北京时间 {until.AddHours(8):MM/dd HH:mm:ss} 自动继续" +
        (personal ? "，个人扩容后可提前" : "");

    internal static DateTime? RetryAt(GatewayRawResponse result, DateTime now, int attempt)
    {
        if (result.Success || result.StatusCode != 429) return null;
        if (result.RejectedUntilUtc is { } reset) return reset;
        if (attempt >= 5) return null;
        return result.ErrorCode switch
        {
            "PROVIDER_CONCURRENCY_EXHAUSTED" => now.AddSeconds(Math.Min(15, 2 << attempt)),
            "PROVIDER_RATE_LIMIT_EXHAUSTED" => SpeechRequestRate.Start(now, 60).AddMinutes(1),
            _ => null,
        };
    }
}
