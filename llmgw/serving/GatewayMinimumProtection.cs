using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.GatewayTransport;

namespace PrdAgent.LlmGatewayHost;

/// <summary>
/// 阶段 0 的次数保护。它不是美元预算，也不以部署版本或用户归属推断任务身份。
/// 旧调用缺少执行来源时仍受 general 基线约束；可信自动任务额外受独立窗口约束。
/// </summary>
public sealed record GatewayMinimumRequestIdentity(string Origin, string? SourceDeployment)
{
    public bool Automatic => Origin == "automatic";
    // 仅接纳网关许可验证后的业务主体。旧客户端、未验证凭据仍使用共享保护。
    internal string? VerifiedOwner { get; init; }
    public string? SpeechKey(string tenant, string caller, string type) =>
        !string.IsNullOrWhiteSpace(VerifiedOwner)
        && string.Equals(caller, AppCallerRegistry.McpSpeech.Synthesize, StringComparison.OrdinalIgnoreCase)
        && string.Equals(type, ModelTypes.Tts, StringComparison.OrdinalIgnoreCase)
            ? SpeechRequestRate.UserKey(tenant, VerifiedOwner) : null;
    internal string? RetryRunId { get; init; }
    internal string? RetryServiceKeyId { get; init; }
    public static GatewayMinimumRequestIdentity General { get; } = new("general", null);

    public static GatewayMinimumRequestIdentity Resolve(
        HttpContext http,
        GatewayKeyAuthorization authorization,
        string sourceSystem,
        string ingressProtocol)
    {
        if (!authorization.Allowed || !authorization.Authenticated)
            return General;
        if (http.Items[GatewayTaskAdmission.HttpContextPermitKey] is GatewayTaskPermitRecord permit)
        {
            var owner = http.Items[GatewayTaskAdmission.HttpContextSubjectKey] as string;
            var trusted = permit.TenantId == authorization.TenantId && owner is { Length: > 0 }
                && permit.SubjectUserIds.Contains(owner, StringComparer.Ordinal);
            var identity = permit.Origin == TaskExecutionOrigins.Interactive
                ? General : new GatewayMinimumRequestIdentity("automatic", permit.SourceDeployment);
            return trusted ? identity with { VerifiedOwner = owner } : identity;
        }
        // 无内部任务事实的服务key归入自动额度。用户头、来源头和UserId不能借到人工额度。
        return new("automatic", null);
    }
}

public sealed record GatewayMinimumProtectionDecision(
    bool Rejected,
    string Scope,
    string Origin,
    int WindowSeconds,
    DateTime WindowStart,
    long Count,
    int Limit)
{
    internal GatewayTemporaryQuotaReservation? TemporaryQuota { get; init; }

    public string ErrorCode => Origin == "automatic" ? "AUTOMATIC_CONSUMPTION_LIMITED" : "GATEWAY_SAFETY_LIMITED";
    public string Message => Origin == "automatic"
        ? "后台自动任务已达到平台请求上限，已停止本次调用；请在网关请求记录查看预警并核对任务范围。"
        : "请求频率已达到平台保护上限，请稍后重试；管理员可在网关请求记录查看预警并调整已授权额度。";

    public static GatewayMinimumProtectionDecision Allow { get; } = new(false, "", "general", 0, DateTime.MinValue, 0, 0);
}

/// <summary>仅显式配置启用的速率异常策略；历史为已有的已结束请求计数窗，不推断模型费用或自动放宽限额。</summary>
public sealed record GatewayDynamicRatePolicy(int WindowSeconds, int SampleWindows, int MinimumSamples,
    decimal Multiplier, int MinimumCount)
{
    public static GatewayDynamicRatePolicy? Read(IConfiguration configuration, out string? error)
    {
        error = null;
        const string prefix = "LlmGateway:MinimumProtection:DynamicRateBaseline:";
        var enabledText = configuration[prefix + "Enabled"];
        if (string.IsNullOrWhiteSpace(enabledText)) return null;
        if (!bool.TryParse(enabledText, out var enabled)) { error = "Enabled 必须明确为 true 或 false"; return null; }
        if (!enabled) return null;
        if (!int.TryParse(configuration[prefix + "WindowSeconds"], out var seconds) || seconds is not (60 or 3600 or 86400)
            || !int.TryParse(configuration[prefix + "SampleWindows"], out var samples) || samples is < 2 or > 1440
            || (long)samples * seconds > 172800
            || !int.TryParse(configuration[prefix + "MinimumSamples"], out var minimumSamples) || minimumSamples < 2 || minimumSamples > samples
            || !decimal.TryParse(configuration[prefix + "Multiplier"], NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var multiplier)
            || multiplier <= 1m || multiplier > 1000m
            || !int.TryParse(configuration[prefix + "MinimumCount"], out var minimumCount) || minimumCount < 1)
        {
            error = "须显式配置分钟/小时/日窗口、2至1440个且不超过两天的历史窗口、有效最少样本、1至1000之间的增长倍数及正数最小请求量";
            return null;
        }
        return new(seconds, samples, minimumSamples, multiplier, minimumCount);
    }

    public GatewayDynamicRateBaseline? Evaluate(IReadOnlyList<long> counts)
    {
        if (counts.Count < MinimumSamples || counts.Count > SampleWindows || counts.Any(count => count < 0)) return null;
        var average = counts.Sum(count => (decimal)count) / counts.Count;
        var threshold = Math.Max(MinimumCount, decimal.Ceiling(average * Multiplier));
        return threshold > int.MaxValue ? null : new(average, counts.Count, (int)threshold, SampleWindows, Multiplier);
    }
}

public sealed record GatewayDynamicRateBaseline(decimal Average, int Samples, int Threshold, int LookbackWindows, decimal Multiplier);

public sealed class GatewayMinimumProtectionCoordinator
{
    public const string WindowsCollection = SpeechRequestRate.Windows;
    public const string AlertsCollection = GatewayTemporaryQuotaStore.AlertsCollection;
    private readonly LlmGatewayDataContext _data;
    private readonly IConfiguration _configuration;
    private readonly ILogger<GatewayMinimumProtectionCoordinator> _logger;
    private readonly GatewayTemporaryQuotaStore _temporaryQuota;
    private readonly GatewayConsumptionRetryStore _retries;
    private int _invalidDynamicPolicyReported;

    public GatewayMinimumProtectionCoordinator(
        LlmGatewayDataContext data,
        IConfiguration configuration,
        ILogger<GatewayMinimumProtectionCoordinator> logger)
    {
        (_data, _configuration, _logger) = (data, configuration, logger);
        _temporaryQuota = new(data.Database, logger);
        _retries = new(data.Database);
    }

    public async Task<GatewayMinimumProtectionDecision> CheckAsync(
        string tenantId,
        string appCallerCode,
        string requestType,
        string? teamId,
        string requestId,
        GatewayMinimumRequestIdentity identity,
        int? tenantRateLimitPerMinute,
        int? callerRateLimitPerMinute,
        CancellationToken ct)
    {
        var minimum = await CheckBeforeOtherGovernanceAsync(tenantId, appCallerCode, requestType, teamId, requestId,
            identity, tenantRateLimitPerMinute, callerRateLimitPerMinute, ct);
        return minimum.Rejected ? minimum
            : await CompleteTemporaryQuotaAsync(minimum, tenantId, appCallerCode, requestType, teamId, requestId, identity, ct)
                ?? GatewayMinimumProtectionDecision.Allow;
    }

    internal async Task<GatewayMinimumProtectionDecision> CheckBeforeOtherGovernanceAsync(
        string tenantId,
        string appCallerCode,
        string requestType,
        string? teamId,
        string requestId,
        GatewayMinimumRequestIdentity identity,
        int? tenantRateLimitPerMinute,
        int? callerRateLimitPerMinute,
        CancellationToken ct)
    {
        var caller = GatewayAppCallerIdentity.NormalizePart(appCallerCode);
        var type = GatewayAppCallerIdentity.NormalizePart(requestType);
        var personal = identity.SpeechKey(tenantId, caller, type);
        var callerScope = personal is null ? "app-caller" : SpeechRequestRate.Scope;
        var limits = new List<(string Scope, string Origin, int Seconds, int Limit)>();
        if (identity.Automatic)
        {
            // 自动任务越限后先拒绝，不让其持续重试耗尽正常用户共用的 general 窗口。
            AddLimits(limits, callerScope, "automatic", "AutomaticAppCaller", 20, 100, 500);
            AddLimits(limits, "tenant", "automatic", "AutomaticTenant", 60, 300, 1500);
        }
        // 一般与自动基线独立，自动任务成功也不占用正常用户的 fallback 额度。
        // 已明确配置的正数 RPM 继续由既有共享限流执行，仍覆盖全部调用。
        if (!identity.Automatic)
        {
            if (tenantRateLimitPerMinute is null or <= 0)
                AddLimits(limits, "tenant", "general", "Tenant", 600, 6000, 20000);
            if (callerRateLimitPerMinute is null or <= 0)
                AddLimits(limits, callerScope, "general", "AppCaller", 120, 1000, 5000);
        }

        var dynamicPolicy = GatewayDynamicRatePolicy.Read(_configuration, out var policyError);
        if (policyError is not null && Interlocked.Exchange(ref _invalidDynamicPolicyReported, 1) == 0)
            _logger.LogWarning("[GatewaySafety] 动态速率预警策略未启用：{Reason}；固定保护保持有效", policyError);
        var dynamicScopes = new HashSet<string>(StringComparer.Ordinal);
        var now = DateTime.UtcNow;
        GatewayTemporaryQuotaReservation? heldQuota = null;
        GatewayMinimumProtectionDecision? temporaryQuota = null;
        try
        {
            var multiplier = 1;
            if (personal != null && GatewayDailySpendAlert.SettingsScope(_configuration["CDS_PROJECT_ID"],
                _configuration["CDS_PREVIEW_URL"]) is { } boundary)
            {
                var key = SpeechRequestRate.BoostId(tenantId, boundary, personal);
                var slot = await _data.Database.GetCollection<BsonDocument>(SpeechRequestRate.Boosts)
                    .Find(Builders<BsonDocument>.Filter.Eq("_id", key)).FirstOrDefaultAsync(ct);
                multiplier = SpeechRequestRate.Multiplier(slot, now);
            }
            foreach (var (scope, origin, seconds, baseline) in limits)
            {
                var userKey = scope == SpeechRequestRate.Scope ? personal : null;
                var limit = userKey is null ? baseline : SpeechRequestRate.Limit(baseline, multiplier);
                var windowStart = WindowStart(now, seconds);
                // tenant 合并所有调用方和请求类型；caller 合并全部实例和部署版本。
                var counterCaller = scope == "tenant" ? "$tenant" : caller;
                var counterType = scope == "tenant" ? "$aggregate" : type;
                var count = await IncrementWindowAsync(tenantId, counterCaller, counterType, scope, origin, seconds, windowStart, ct, userKey, baseline);
                // Count every attempt. An active override takes precedence over a
                // one-off quota and must never publish a false blocked incident.
                var blocked = count > limit && !await HasRateReliefAsync(tenantId, scope, caller, ct);
                if (blocked && GatewayTemporaryQuotaStore.AppliesTo(scope, origin, seconds))
                {
                    var alertId = Identity("alert", tenantId, counterCaller, counterType, scope, origin, seconds, windowStart) + ":blocked";
                    heldQuota = await _temporaryQuota.TryReserveAsync(alertId, tenantId, ct);
                    if (heldQuota is not null)
                    {
                        temporaryQuota = new(false, scope, origin, seconds, windowStart, count, limit)
                        {
                            TemporaryQuota = heldQuota,
                        };
                        blocked = false;
                    }
                    else
                        await RecordHourlyRetryAsync(alertId, tenantId, counterCaller, requestId, windowStart.AddSeconds(seconds), identity, ct);
                }
                if (blocked || count <= limit)
                    await ObserveAsync(tenantId, counterCaller, counterType, scope == "tenant" ? null : teamId,
                        requestId, identity.SourceDeployment, scope, origin, seconds, windowStart, count, limit, ct, userKey: userKey);
                if (dynamicPolicy?.WindowSeconds == seconds)
                {
                    dynamicScopes.Add(scope);
                    await ObserveDynamicSafeAsync(dynamicPolicy, tenantId, counterCaller, counterType, scope == "tenant" ? null : teamId,
                        requestId, identity.SourceDeployment, scope, origin, windowStart, count, ct, userKey);
                }
                if (blocked)
                    return new(true, scope, origin, seconds, windowStart, count, limit);
            }
            // 显式 RPM 配置会跳过 fallback 窗口；动态观测仍复用相同计数集合，不覆盖其硬限制。
            if (dynamicPolicy is not null)
            {
                foreach (var scope in new[] { "tenant", callerScope }.Where(scope => !dynamicScopes.Contains(scope)))
                    await ObserveDynamicSafeAsync(dynamicPolicy, tenantId, scope == "tenant" ? "$tenant" : caller,
                        scope == "tenant" ? "$aggregate" : type, scope == "tenant" ? null : teamId, requestId,
                        identity.SourceDeployment, scope, identity.Automatic ? "automatic" : "general", WindowStart(now, dynamicPolicy.WindowSeconds), null, ct,
                        scope == SpeechRequestRate.Scope ? personal : null);
            }
            heldQuota = null; // 返回的决定将占用交给剩余治理步骤。
            return temporaryQuota ?? GatewayMinimumProtectionDecision.Allow;
        }
        finally
        {
            if (heldQuota is not null)
                await ReleaseTemporaryQuotaAsync(heldQuota);
        }
    }

    internal Task ReleaseTemporaryQuotaAsync(GatewayTemporaryQuotaReservation reservation) => _temporaryQuota.ReleaseAsync(reservation);

    internal async Task<GatewayMinimumProtectionDecision?> CompleteTemporaryQuotaAsync(
        GatewayMinimumProtectionDecision candidate, string tenantId, string appCallerCode, string requestType,
        string? teamId, string requestId, GatewayMinimumRequestIdentity identity, CancellationToken ct)
    {
        if (candidate.TemporaryQuota is not { } reservation)
            return null;

        var consumed = false;
        try
        {
            consumed = await _temporaryQuota.TryConsumeAsync(reservation, ct);
            if (consumed)
                return null;
        }
        finally
        {
            if (!consumed)
                await ReleaseTemporaryQuotaAsync(reservation);
        }

        var caller = GatewayAppCallerIdentity.NormalizePart(appCallerCode);
        var type = GatewayAppCallerIdentity.NormalizePart(requestType);
        await RecordHourlyRetryAsync(reservation.AlertId, tenantId, caller, requestId,
            candidate.WindowStart.AddSeconds(candidate.WindowSeconds), identity, ct);
        await ObserveAsync(tenantId, caller, type, teamId, requestId, identity.SourceDeployment, candidate.Scope,
            candidate.Origin, candidate.WindowSeconds, candidate.WindowStart, candidate.Count, candidate.Limit, ct);
        return candidate with { Rejected = true, TemporaryQuota = null };
    }

    private async Task RecordHourlyRetryAsync(string alertId, string tenantId, string caller, string requestId,
        DateTime restoresAt, GatewayMinimumRequestIdentity identity, CancellationToken ct)
    {
        if (identity.RetryServiceKeyId is not { } serviceKeyId || identity.RetryRunId is not { } runId) return;
        try
        {
            await _retries.RecordAsync(alertId, new(tenantId, serviceKeyId, caller), runId, requestId, restoresAt, ct);
        }
        catch (MongoException error)
        {
            _logger.LogWarning(error, "[GatewaySafety] Could not associate blocked request {RequestId} with retry run", requestId);
        }
    }

    // Only consult the indexed slots on an actual overage. No process-local cache:
    // a restore on one console replica must affect the next request on all hosts.
    internal async Task<bool> HasRateReliefAsync(string tenantId, string scope, string caller, CancellationToken ct)
    {
        BsonDocument Slot(string code) => new() { { "TenantId", tenantId }, { "Caller", code } };
        var keys = new List<BsonDocument> { Slot("") };
        if (scope == "app-caller" && !string.IsNullOrWhiteSpace(caller))
            keys.Add(Slot(caller.Trim().ToUpperInvariant()));
        var where = Builders<BsonDocument>.Filter;
        var active = where.In("_id", keys) & where.Eq("TenantId", tenantId)
            & where.Eq("RestoredAt", BsonNull.Value) & where.Gt("ExpiresAt", DateTime.UtcNow);
        return await _data.Database.GetCollection<BsonDocument>("llmgw_rate_reliefs")
            .Find(active).AnyAsync(ct);
    }

    private async Task<long> IncrementWindowAsync(string tenantId, string caller, string type, string scope, string origin,
        int seconds, DateTime windowStart, CancellationToken ct, string? userKey = null, int baseline = 0)
    {
        var windows = _data.Database.GetCollection<BsonDocument>(WindowsCollection);
        var key = userKey is null ? Identity("window", tenantId, caller, type, scope, origin, seconds, windowStart)
            : SpeechRequestRate.Key("window", tenantId, userKey, origin, seconds, windowStart);
        var filter = Builders<BsonDocument>.Filter.Eq("_id", key)
            & Builders<BsonDocument>.Filter.Eq("TenantId", tenantId);
        var update = Builders<BsonDocument>.Update.SetOnInsert("TenantId", tenantId).SetOnInsert("AppCallerCode", caller)
            .SetOnInsert("RequestType", type).SetOnInsert("Scope", scope).SetOnInsert("Origin", origin)
            .SetOnInsert("WindowSeconds", seconds).SetOnInsert("WindowStart", windowStart)
            .SetOnInsert("ExpiresAt", windowStart.AddSeconds(seconds).AddDays(2)).Inc("Count", 1);
        if (userKey is not null)
            update = update.SetOnInsert("SpeechUserKey", userKey).Set("BaseLimit", baseline);
        BsonDocument window;
        try
        {
            window = await windows.FindOneAndUpdateAsync(filter, update,
                new FindOneAndUpdateOptions<BsonDocument> { IsUpsert = true, ReturnDocument = ReturnDocument.After }, ct);
        }
        catch (MongoException ex) when (IsDuplicate(ex))
        {
            window = await windows.FindOneAndUpdateAsync(filter, update,
                new FindOneAndUpdateOptions<BsonDocument> { ReturnDocument = ReturnDocument.After }, ct)
                ?? throw new InvalidOperationException("shared safety counter disappeared after duplicate upsert");
        }
        return window["Count"].ToInt64();
    }

    private async Task ObserveDynamicSafeAsync(GatewayDynamicRatePolicy policy, string tenantId, string caller, string type,
        string? teamId, string requestId, string? deployment, string scope, string origin, DateTime currentStart,
        long? count, CancellationToken ct, string? userKey)
    {
        var callerToken = ct;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(1));
        ct = deadline.Token;
        try
        {
            var windows = _data.Database.GetCollection<BsonDocument>(WindowsCollection);
            // 查询辅助索引由DBA清单维护；请求路径不执行DDL，_id仍保证共享计数和告警幂等。
            count ??= await IncrementWindowAsync(tenantId, caller, type, scope, origin, policy.WindowSeconds, currentStart, ct, userKey);
            var filter = Builders<BsonDocument>.Filter.Eq("TenantId", tenantId)
                & Builders<BsonDocument>.Filter.Eq("AppCallerCode", caller) & Builders<BsonDocument>.Filter.Eq("RequestType", type)
                & Builders<BsonDocument>.Filter.Eq("Scope", scope) & Builders<BsonDocument>.Filter.Eq("Origin", origin)
                & Builders<BsonDocument>.Filter.Eq("WindowSeconds", policy.WindowSeconds)
                & Builders<BsonDocument>.Filter.Gte("WindowStart", currentStart.AddSeconds(-(long)policy.SampleWindows * policy.WindowSeconds))
                & Builders<BsonDocument>.Filter.Lt("WindowStart", currentStart)
                & Builders<BsonDocument>.Filter.Gte("Count", 0);
            if (userKey != null) filter &= Builders<BsonDocument>.Filter.Eq("SpeechUserKey", userKey);
            var previous = await windows.Find(filter).Sort(Builders<BsonDocument>.Sort.Descending("WindowStart"))
                .Limit(policy.SampleWindows).ToListAsync(ct);
            var baseline = policy.Evaluate(previous.Select(window => window["Count"].ToInt64()).ToArray());
            if (baseline is not null)
                await ObserveAsync(tenantId, caller, type, teamId, requestId, deployment, scope, origin,
                    policy.WindowSeconds, currentStart, count.Value, baseline.Threshold, ct, baseline, userKey);
        }
        catch (OperationCanceledException) when (callerToken.IsCancellationRequested) { throw; }
        catch (Exception error)
        {
            // 观测、历史与通知故障都不能改变固定保护的裁决。
            _logger.LogWarning(error, "[GatewaySafety] 动态速率预警不可用；固定保护保持有效");
        }
    }

    public async Task ObserveAsync(
        string tenantId,
        string appCallerCode,
        string requestType,
        string? teamId,
        string requestId,
        string? sourceDeployment,
        string scope,
        string origin,
        int seconds,
        DateTime windowStart,
        long count,
        int limit,
        CancellationToken ct,
        GatewayDynamicRateBaseline? baseline = null, string? userKey = null)
    {
        if (limit <= 0 || count < (baseline?.Threshold ?? Math.Max(1, (long)Math.Ceiling(limit * WarningPercent / 100m)))) return;
        var kind = baseline is not null ? "warning" : count > limit ? "blocked" : "warning";
        var prefix = baseline is null ? "alert" : "dynamic-alert";
        var id = (userKey is null ? Identity(prefix, tenantId, appCallerCode, requestType, scope, origin, seconds, windowStart)
            : SpeechRequestRate.Key(prefix, tenantId, userKey, origin, seconds, windowStart)) + ":" + kind;
        var now = DateTime.UtcNow;
        var update = Builders<BsonDocument>.Update
            .SetOnInsert("TenantId", tenantId)
            .SetOnInsert("AppCallerCode", appCallerCode)
            .SetOnInsert("RequestType", requestType)
            .SetOnInsert("TeamId", teamId is null ? (BsonValue)BsonNull.Value : new BsonString(teamId))
            .SetOnInsert("WindowStart", windowStart)
            .SetOnInsert("WindowSeconds", seconds)
            .SetOnInsert("Scope", scope)
            .SetOnInsert("Origin", origin)
            .SetOnInsert("SourceDeployment", sourceDeployment is null ? (BsonValue)BsonNull.Value : new BsonString(sourceDeployment))
            .SetOnInsert("Kind", kind)
            .SetOnInsert("Metric", baseline is null ? "requests" : "request_rate_baseline")
            .SetOnInsert("RequestId", requestId)
            .SetOnInsert("CreatedAt", now)
            .SetOnInsert("Status", "open")
            .Set("UpdatedAt", now)
            .Set("Limit", limit)
            .Set("ThresholdPercent", baseline is null ? WarningPercent : 100)
            .Max("Count", count);
        if (userKey != null) update = update.SetOnInsert("SpeechUserKey", userKey);
        if (baseline is not null)
            update = update.Set("BaselineAverage", new Decimal128(baseline.Average)).Set("BaselineSamples", baseline.Samples)
                .Set("BaselineLookbackWindows", baseline.LookbackWindows).Set("BaselineMultiplier", new Decimal128(baseline.Multiplier));
        try
        {
            var alerts = _data.Database.GetCollection<BsonDocument>(AlertsCollection);
            var filter = Builders<BsonDocument>.Filter.Eq("_id", id) & Builders<BsonDocument>.Filter.Eq("TenantId", tenantId);
            try { await alerts.UpdateOneAsync(filter, update, new UpdateOptions { IsUpsert = true }, ct); }
            catch (MongoException ex) when (IsDuplicate(ex))
            {
                await alerts.UpdateOneAsync(filter, update, cancellationToken: ct);
            }
        }
        catch (Exception ex)
        {
            // 通知及告警落库故障不得清零计数、放开硬限制或使正常用户请求失败。
            _logger.LogError(ex, "[GatewaySafety] durable alert unavailable for tenant {TenantId}, scope {Scope}, kind {Kind}", tenantId, scope, kind);
        }
    }

    private int WarningPercent => Math.Clamp(_configuration.GetValue("LlmGateway:MinimumProtection:WarningPercent", 80), 1, 100);

    private void AddLimits(List<(string, string, int, int)> limits, string scope, string origin, string prefix,
        int minute, int hour, int day)
    {
        limits.Add((scope, origin, 60, PositiveLimit(prefix + "PerMinute", minute)));
        limits.Add((scope, origin, 3600, PositiveLimit(prefix + "PerHour", hour)));
        limits.Add((scope, origin, 86400, PositiveLimit(prefix + "PerDay", day)));
    }

    private int PositiveLimit(string name, int fallback)
    {
        var value = _configuration.GetValue("LlmGateway:MinimumProtection:" + name, fallback);
        return value > 0 ? value : fallback;
    }

    public static void ApplyHeaders(HttpContext http, GatewayMinimumProtectionDecision decision)
    {
        if (!decision.Rejected) return;
        var reset = decision.WindowStart.AddSeconds(decision.WindowSeconds);
        http.Response.Headers.RetryAfter = Math.Max(1, (int)Math.Ceiling((reset - DateTime.UtcNow).TotalSeconds)).ToString();
        http.Response.Headers["X-RateLimit-Limit"] = decision.Limit.ToString();
        http.Response.Headers["X-RateLimit-Remaining"] = "0";
        http.Response.Headers["X-RateLimit-Reset"] = new DateTimeOffset(reset).ToUnixTimeSeconds().ToString();
        http.Response.Headers["X-LLMGW-Safety-Scope"] = decision.Scope;
        http.Response.Headers["X-LLMGW-Safety-Origin"] = decision.Origin;
        http.Response.Headers["X-LLMGW-Safety-Window-Seconds"] = decision.WindowSeconds.ToString();
    }

    private static DateTime WindowStart(DateTime now, int seconds)
        => new(now.Ticks - now.Ticks % TimeSpan.FromSeconds(seconds).Ticks, DateTimeKind.Utc);

    private static string Identity(string prefix, string tenant, string caller, string type, string scope, string origin, int seconds, DateTime start)
        => prefix + ":" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(
            new { tenant, caller, type, scope, origin, seconds, start = start.Ticks })))).ToLowerInvariant();

    private static bool IsDuplicate(MongoException ex)
        => ex is MongoWriteException { WriteError.Category: ServerErrorCategory.DuplicateKey }
           || ex is MongoCommandException { Code: 11000 or 11001 };
}
