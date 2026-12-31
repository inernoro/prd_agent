using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Costs;
using PrdAgent.LlmGw.KeyLoop;
using PrdAgent.LlmGw.Logs;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.ProactiveGovernance;
using PrdAgent.LlmGw.Provisioning;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.Overview;

public sealed class OverviewConsoleCache
{
    private sealed record CacheEntry(
        OverviewConsoleResponseDto Value,
        DateTime FreshUntilUtc,
        DateTime StaleUntilUtc);

    private readonly ConcurrentDictionary<string, CacheEntry> _entries = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, Lazy<Task<OverviewConsoleResponseDto>>> _inFlight = new(StringComparer.Ordinal);
    private readonly TimeSpan _freshTtl;
    private readonly TimeSpan _staleTtl;
    private readonly TimeSpan _computeTimeout;
    private readonly Func<DateTime> _utcNow;

    public OverviewConsoleCache(
        TimeSpan? freshTtl = null,
        TimeSpan? staleTtl = null,
        TimeSpan? computeTimeout = null,
        Func<DateTime>? utcNow = null)
    {
        _freshTtl = freshTtl ?? TimeSpan.FromSeconds(25);
        _staleTtl = staleTtl ?? TimeSpan.FromSeconds(60);
        _computeTimeout = computeTimeout ?? TimeSpan.FromSeconds(25);
        _utcNow = utcNow ?? (() => DateTime.UtcNow);
    }

    public async Task<(OverviewConsoleResponseDto Data, string Status)> GetOrComputeAsync(
        string key,
        Func<CancellationToken, Task<OverviewConsoleResponseDto>> factory,
        CancellationToken callerCt)
    {
        var now = _utcNow();
        if (_entries.TryGetValue(key, out var entry))
        {
            if (now <= entry.FreshUntilUtc)
            {
                return (entry.Value, "HIT");
            }
            if (now <= entry.StaleUntilUtc)
            {
                _ = TriggerBackgroundRefresh(key, factory);
                return (entry.Value, "STALE");
            }
        }

        var sharedTask = StartOrJoinFlight(key, factory);
        var data = await sharedTask.WaitAsync(callerCt);
        return (data, "MISS");
    }

    private Task TriggerBackgroundRefresh(
        string key,
        Func<CancellationToken, Task<OverviewConsoleResponseDto>> factory)
    {
        var task = StartOrJoinFlight(key, factory);
        return task.ContinueWith(
            _ => { },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }

    private Task<OverviewConsoleResponseDto> StartOrJoinFlight(
        string key,
        Func<CancellationToken, Task<OverviewConsoleResponseDto>> factory)
    {
        var lazy = _inFlight.GetOrAdd(
            key,
            _ => new Lazy<Task<OverviewConsoleResponseDto>>(
                () => ComputeAndStoreAsync(key, factory),
                LazyThreadSafetyMode.ExecutionAndPublication));
        return lazy.Value;
    }

    private async Task<OverviewConsoleResponseDto> ComputeAndStoreAsync(
        string key,
        Func<CancellationToken, Task<OverviewConsoleResponseDto>> factory)
    {
        using var cts = new CancellationTokenSource(_computeTimeout);
        try
        {
            var data = await factory(cts.Token);
            var storedAt = _utcNow();
            EvictExpired(storedAt);
            _entries[key] = new CacheEntry(data, storedAt + _freshTtl, storedAt + _staleTtl);
            return data;
        }
        finally
        {
            _inFlight.TryRemove(key, out _);
        }
    }

    private void EvictExpired(DateTime nowUtc)
    {
        if (_entries.Count <= 128) return;
        foreach (var kv in _entries)
        {
            if (nowUtc > kv.Value.StaleUntilUtc)
            {
                _entries.TryRemove(kv.Key, out _);
            }
        }
    }
}

public static class OverviewConsoleEndpoints
{
    private const int MaxBucketDetailDays = 31;
    private static readonly TimeSpan ChinaOffset = TimeSpan.FromHours(8);

    public static readonly BsonDocument ExcludePurposeExprStage = BsonDocument.Parse("""
        { "$match": { "$expr": { "$not": { "$in": [
            { "$toLower": { "$trim": { "input": { "$convert": { "input": "$RequestPurpose", "to": "string", "onError": "", "onNull": "" } } } } },
            ["key-verification", "model-test"]
        ] } } } }
        """);

    /// <summary>
    /// 概览聚合白名单投影：仅取 GatewaySpend 与概览统计必需字段，绝不传输请求体、响应体、思考文本、完整 ProviderAttempts 或流式正文。
    /// </summary>
    public static readonly BsonDocument OverviewPreProjectStage = BsonDocument.Parse("""
        { "$project": {
            "_id": 0,
            "StartedAt": 1,
            "Status": 1,
            "StatusCode": 1,
            "DurationMs": 1,
            "ReconciliationStatus": 1,
            "UserId": 1,
            "AppCallerCode": 1,
            "LogicalModelPublicId": 1,
            "PlatformId": 1,
            "PlatformName": 1,
            "ServiceKeyId": 1,
            "ServiceKeyPrefix": 1,
            "IsHealthProbe": 1,
            "RequestPurpose": 1,
            "InputTokens": 1,
            "OutputTokens": 1,
            "CacheReadInputTokens": 1,
            "CacheCreationInputTokens": 1,
            "CacheCreationCountedInsideInput": 1,
            "TokenUsageSource": 1,
            "ImageSuccessCount": 1,
            "ProviderReportedCost": 1,
            "ProviderCostCurrency": 1,
            "EstimatedCost": 1,
            "EstimatedCostCurrency": 1,
            "EstimatedCostUsd": 1,
            "EstimatedCacheReadCost": 1,
            "CostStatus": 1,
            "CostUnpricedReason": 1,
            "PricePerCall": 1,
            "PriceCurrency": 1,
            "PriceSource": 1,
            "InputPricePerMillion": 1,
            "OutputPricePerMillion": 1,
            "CachedInputPricePerMillion": 1,
            "CacheWritePricePerMillion": 1,
            "ApiBase": 1,
            "Model": 1,
            "Provider": 1,
            "Protocol": 1,
            "RequestType": 1,
            "ExchangeTransformerType": 1,
            "IsStreaming": 1,
            "ServiceTier": 1,
            "ProviderAttempts.ReachedProvider": 1,
            "ProviderAttempts.SpeechBillingResourceId": 1,
            "AnswerText": { "$cond": [
                { "$or": [ { "$eq": ["$RequestType", "tts"] }, { "$eq": ["$RequestType", "asr"] }, { "$ne": ["$IsStreaming", true] } ] },
                "$AnswerText",
                ""
            ] }
        } }
        """);

    public static readonly BsonDocument AnomalyPreProjectStage = BsonDocument.Parse("""
        { "$project": {
            "_id": 0,
            "StartedAt": 1,
            "AppCallerCode": 1,
            "AppCallerCodeDisplayName": 1,
            "Status": 1,
            "Provider": 1,
            "StatusCode": 1,
            "Error": 1,
            "IsFallback": 1,
            "IsHealthProbe": 1,
            "RequestPurpose": 1
        } }
        """);

    public static void MapOverviewConsoleEndpoints(
        this WebApplication app,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        IConfiguration config,
        JsonSerializerOptions jsonOptions,
        string internalTenantId,
        string gitCommit)
    {
        var logs = gatewayDatabase.GetCollection<BsonDocument>("llmrequestlogs");
        var gwPlatforms = gatewayDatabase.GetCollection<BsonDocument>("llmgw_platforms");
        var gwModels = gatewayDatabase.GetCollection<BsonDocument>("llmgw_models");
        var serviceKeys = gatewayDatabase.GetCollection<BsonDocument>("llmgw_service_keys");
        var legacyKeyCutovers = gatewayDatabase.GetCollection<BsonDocument>("llmgw_legacy_key_cutovers");
        var legacyKeyUsage = gatewayDatabase.GetCollection<BsonDocument>("llmgw_legacy_key_usage");
        var keyLoopAlerts = gatewayDatabase.GetCollection<BsonDocument>(KeyLoopConstants.KeyAlertsCollection);
        var mapPlatforms = mapDatabase.GetCollection<BsonDocument>("llmplatforms");
        var mapModels = mapDatabase.GetCollection<BsonDocument>("llmmodels");

        var overviewCache = new OverviewConsoleCache();

        app.MapGet("/gw/overview/console", async (HttpContext http, string? range) =>
        {
            if (!OverviewConsolePolicy.TryParseRange(range, out var spec))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_RANGE", "range 仅支持 24h、7d 或 30d"),
                    jsonOptions,
                    statusCode: 400);
            }

            var sw = Stopwatch.StartNew();
            var ct = http.RequestAborted;
            var access = TenantAccess.GetRequired(http);
            var isInternalTenant = string.Equals(access.TenantId, internalTenantId, StringComparison.Ordinal);
            var canReadRecentRequests = TenantAccess.HasPermission(http.User, LlmGwPermissions.LogsRead);
            var isTenantWideRole = access.Role is LlmGwTenantRoles.Owner or LlmGwTenantRoles.Admin or LlmGwTenantRoles.Billing;

            var cacheKey = OverviewConsolePolicy.BuildOverviewCacheKey(
                access.TenantId,
                isInternalTenant,
                access.Role,
                canReadRecentRequests,
                access.TeamIds,
                access.UserId,
                access.ExternalUserId,
                spec.Range,
                isTenantWideRole);

            // 提前构建与 HttpContext 解耦的查询过滤器，确保 stale-while-revalidate 后台刷新绝不持有已释放的 HttpContext。
            var tenantFilter = Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId);
            var teamScopeFilter = BuildTeamScopeFilter(access, isTenantWideRole);

            var (response, cacheStatus) = await overviewCache.GetOrComputeAsync(
                cacheKey,
                async computeCt =>
                {
                    var nowUtc = DateTime.UtcNow;
                    var currentFromUtc = nowUtc - spec.Duration;
                    var prevFromUtc = currentFromUtc - spec.Duration;
                    var anomalyCutoffUtc = nowUtc.AddMinutes(-10);

                    var currentFilter = Builders<BsonDocument>.Filter.And(
                        teamScopeFilter,
                        BuildOverviewBusinessLogFilter(currentFromUtc, nowUtc));
                    var prevFilter = Builders<BsonDocument>.Filter.And(
                        teamScopeFilter,
                        BuildOverviewBusinessLogFilter(prevFromUtc, currentFromUtc));
                    var anomalyFilter = Builders<BsonDocument>.Filter.And(
                        teamScopeFilter,
                        BuildOverviewBusinessLogFilter(anomalyCutoffUtc, nowUtc));

                    var pingSw = Stopwatch.StartNew();
                    var pingTask = gatewayDatabase.RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1), cancellationToken: computeCt)
                        .ContinueWith(t =>
                        {
                            pingSw.Stop();
                            t.GetAwaiter().GetResult();
                            return Math.Max(1L, pingSw.ElapsedMilliseconds);
                        }, computeCt, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);

                    var keyProjection = Builders<BsonDocument>.Projection.Include("Name").Include("KeyPrefix");
                    var keyDocsTask = serviceKeys.Find(teamScopeFilter).Project(keyProjection).ToListAsync(computeCt);

                    var curPipeline = BuildCurrentWindowPipeline(currentFilter, spec, currentFromUtc, nowUtc);
                    var prevPipeline = BuildPrevWindowPipeline(prevFilter, prevFromUtc, currentFromUtc);
                    var curAggTask = logs.Aggregate<BsonDocument>(curPipeline, new AggregateOptions { AllowDiskUse = true }).FirstAsync(computeCt);
                    var prevAggTask = logs.Aggregate<BsonDocument>(prevPipeline, new AggregateOptions { AllowDiskUse = true }).FirstAsync(computeCt);

                    var anomalyPipeline = new[]
                    {
                        new BsonDocument("$match", RenderFilter(anomalyFilter)),
                        AnomalyPreProjectStage,
                        ExcludePurposeExprStage,
                    };
                    var anomalyDocsTask = logs.Aggregate<BsonDocument>(anomalyPipeline).ToListAsync(computeCt);

                    var gwPlatformDocsTask = gwPlatforms.Find(tenantFilter).ToListAsync(computeCt);
                    var mapPlatformDocsTask = isInternalTenant
                        ? mapPlatforms.Find(FilterDefinition<BsonDocument>.Empty).ToListAsync(computeCt)
                        : Task.FromResult(new List<BsonDocument>());
                    var gwModelDocsTask = gwModels.Find(tenantFilter).ToListAsync(computeCt);
                    var mapModelDocsTask = isInternalTenant
                        ? mapModels.Find(FilterDefinition<BsonDocument>.Empty).ToListAsync(computeCt)
                        : Task.FromResult(new List<BsonDocument>());

                    var recentDocsTask = canReadRecentRequests
                        ? logs.Aggregate()
                            .Match(currentFilter)
                            .Sort(Builders<BsonDocument>.Sort.Descending("StartedAt"))
                            .Limit(30)
                            .AppendStage<BsonDocument>(LogTaskQuery.SummaryPreProjectStage)
                            .WithAmounts()
                            .AppendStage<BsonDocument>(GatewaySpend.ForUsdSummary())
                            .ToListAsync(computeCt)
                        : Task.FromResult(new List<BsonDocument>());

                    var openAlertDocsTask = keyLoopAlerts.Find(Builders<BsonDocument>.Filter.And(
                            Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                            Builders<BsonDocument>.Filter.Eq("Status", "open")))
                        .Sort(Builders<BsonDocument>.Sort.Descending("UpdatedAt"))
                        .Limit(20)
                        .ToListAsync(computeCt);

                    async Task<BsonDocument?> LoadCutoverAsync()
                        => await legacyKeyCutovers.Find(tenantFilter).FirstOrDefaultAsync(computeCt);
                    var cutoverPolicyTask = isInternalTenant
                        ? LoadCutoverAsync()
                        : Task.FromResult<BsonDocument?>(null);
                    var usageDocsTask = isInternalTenant
                        ? legacyKeyUsage.Find(tenantFilter)
                            .Sort(Builders<BsonDocument>.Sort.Descending("LastSeenAt"))
                            .Limit(100)
                            .ToListAsync(computeCt)
                        : Task.FromResult(new List<BsonDocument>());

                    await Task.WhenAll(
                        pingTask, keyDocsTask, curAggTask, prevAggTask, anomalyDocsTask,
                        gwPlatformDocsTask, mapPlatformDocsTask, gwModelDocsTask, mapModelDocsTask,
                        recentDocsTask, openAlertDocsTask, cutoverPolicyTask, usageDocsTask);

                    var latencyMs = await pingTask;
                    var keyDocs = await keyDocsTask;
                    var keyNamesById = keyDocs
                        .Where(d => !string.IsNullOrWhiteSpace(d.GetStringOrEmpty("_id")))
                        .ToDictionary(
                            d => d.GetStringOrEmpty("_id"),
                            d =>
                            {
                                var name = d.AsNullableString("Name")?.Trim();
                                var prefix = d.AsNullableString("KeyPrefix")?.Trim();
                                return !string.IsNullOrWhiteSpace(name) ? name : (!string.IsNullOrWhiteSpace(prefix) ? prefix : "未命名密钥");
                            },
                            StringComparer.Ordinal);

                    var curAgg = ParseCurrentWindowResult(await curAggTask, spec, currentFromUtc, nowUtc, keyNamesById);
                    var prevAgg = ParsePrevWindowResult(await prevAggTask);

                    var gwPlatformDocs = await gwPlatformDocsTask;
                    var mapPlatformDocs = await mapPlatformDocsTask;
                    var gwPlatformIds = gwPlatformDocs
                        .Select(d => d.GetStringOrEmpty("_id"))
                        .Where(x => !string.IsNullOrWhiteSpace(x))
                        .ToHashSet(StringComparer.Ordinal);
                    var allPlatformDocs = gwPlatformDocs
                        .Concat(mapPlatformDocs.Where(d => !gwPlatformIds.Contains(d.GetStringOrEmpty("_id"))))
                        .ToList();

                    var gwModelDocs = await gwModelDocsTask;
                    var mapModelDocs = await mapModelDocsTask;
                    var gwModelIds = gwModelDocs
                        .Select(d => d.GetStringOrEmpty("_id"))
                        .Where(x => !string.IsNullOrWhiteSpace(x))
                        .ToHashSet(StringComparer.Ordinal);
                    var allModelDocs = gwModelDocs
                        .Concat(mapModelDocs.Where(d => !gwModelIds.Contains(d.GetStringOrEmpty("_id"))))
                        .ToList();

                    var kpis = curAgg.BuildKpis(prevAgg, spec);
                    var traffic = curAgg.BuildTrafficBuckets(spec, currentFromUtc, nowUtc);
                    var axisLabels = OverviewConsolePolicy.BuildAxisLabels(spec.Range, currentFromUtc, nowUtc);

                    var recentDocs = canReadRecentRequests
                        ? (await recentDocsTask)
                            .Where(d => !OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                                d.AsNullableBool("IsHealthProbe"),
                                d.AsNullableString("RequestPurpose")))
                            .Take(20)
                            .ToList()
                        : new List<BsonDocument>();
                    var anomalyDocs = await anomalyDocsTask;

                    var callerCodesToResolve = curAgg.CallerKeys
                        .Concat(recentDocs.Select(d => d.AsNullableString("AppCallerCode")))
                        .Concat(anomalyDocs.Select(d => d.AsNullableString("AppCallerCode")))
                        .Concat(curAgg.PlatformStatsById.Values.SelectMany(s => s.FailedCallerCounts.Keys));
                    var callerDisplayNames = await LogAppCallerNames.ResolveDisplayNamesAsync(
                        teamScopeFilter,
                        isInternalTenant,
                        callerCodesToResolve,
                        gatewayDatabase,
                        mapDatabase,
                        computeCt);

                    var recent = new List<OverviewRecentDto>();
                    if (canReadRecentRequests)
                    {
                        foreach (var doc in recentDocs)
                        {
                            var startedAt = doc.AsNullableUtcDateTime("StartedAt");
                            var status = doc.GetStringOrEmpty("Status").Trim().ToLowerInvariant();
                            var statusCode = doc.AsNullableInt("StatusCode");
                            var durationMs = doc.AsNullableLong("DurationMs");
                            var inputTokens = doc.AsNullableInt("InputTokens") ?? 0;
                            var outputTokens = doc.AsNullableInt("OutputTokens") ?? 0;
                            var inputPrice = doc.AsNullableDecimal("InputPricePerMillion");
                            var outputPrice = doc.AsNullableDecimal("OutputPricePerMillion");
                            var estimatedCost = doc.AsNullableDecimal("EstimatedCost");
                            var estimatedCurrency = doc.AsNullableString("EstimatedCostCurrency");
                            var costStatus = OverviewConsolePolicy.ClassifyLogCostStatus(
                                doc.AsNullableString("CostStatus"),
                                inputTokens,
                                outputTokens,
                                inputPrice,
                                outputPrice,
                                estimatedCost,
                                estimatedCurrency);
                            decimal? usdAmount = null;
                            if (costStatus == OverviewConsolePolicy.CostStatusPriced)
                            {
                                usdAmount = doc.AsNullableDecimal("EstimatedCostUsd");
                                if (usdAmount is null && string.Equals(estimatedCurrency?.Trim(), OverviewConsolePolicy.BillingCurrency, StringComparison.OrdinalIgnoreCase))
                                    usdAmount = estimatedCost;
                            }

                            var rawCallerCode = doc.AsNullableString("AppCallerCode")?.Trim();
                            var callerDisplay = LogAppCallerNames.Snapshot(doc);
                            if (string.IsNullOrWhiteSpace(callerDisplay)
                                && !string.IsNullOrWhiteSpace(rawCallerCode)
                                && callerDisplayNames.TryGetValue(rawCallerCode, out var resolvedCaller))
                            {
                                callerDisplay = resolvedCaller;
                            }
                            var caller = callerDisplay;
                            if (string.IsNullOrWhiteSpace(caller))
                            {
                                caller = rawCallerCode;
                            }
                            if (string.IsNullOrWhiteSpace(caller))
                            {
                                caller = doc.AsNullableString("ClientCode")?.Trim()
                                    ?? doc.AsNullableString("SourceSystem")?.Trim()
                                    ?? "未声明调用方";
                            }

                            var model = LogModelIdentity.ForOverview(doc) ?? "未知型号";
                            var ok = string.Equals(status, "succeeded", StringComparison.OrdinalIgnoreCase);
                            var isFailed = string.Equals(status, "failed", StringComparison.OrdinalIgnoreCase);
                            var resultPhrase = isFailed
                                ? FailureDiagnosisPolicy.Classify(
                                    doc.AsNullableString("Provider"),
                                    statusCode,
                                    doc.AsNullableString("Error"),
                                    doc.AsNullableBool("IsFallback") == true).ShortLabel
                                : OverviewConsolePolicy.FormatResultPhrase(
                                    status,
                                    statusCode,
                                    doc.AsNullableBool("IsFallback") == true);
                            recent.Add(new OverviewRecentDto(
                                Id: doc.GetStringOrEmpty("_id"),
                                RequestId: doc.GetStringOrEmpty("RequestId"),
                                StartedAt: startedAt.ToIso() ?? string.Empty,
                                Time: OverviewConsolePolicy.FormatRecentTime(startedAt, spec.Range),
                                Caller: caller!,
                                Model: model!,
                                Ok: ok,
                                Result: resultPhrase,
                                Ms: OverviewConsolePolicy.FormatDurationMs(durationMs),
                                Cost: usdAmount is null && RequestSpend.Read(doc)?.Cny is { } cnyVal
                                    ? string.Create(CultureInfo.InvariantCulture, $"¥{cnyVal:0.00}")
                                    : OverviewConsolePolicy.FormatRecentCost(ok, costStatus, usdAmount),
                                CallerCode: string.IsNullOrWhiteSpace(rawCallerCode) ? null : rawCallerCode));
                        }
                    }

                    var distribution = curAgg.BuildDistribution(callerDisplayNames);
                    var trust = new OverviewTrustDto(
                        Priced: curAgg.PricedCount,
                        Unpriced: curAgg.UnpricedCount,
                        Unreconciled: curAgg.UnreconciledCount);

                    var (upstreams, totalUnhealthyUpstreams, providerTodos, alertedPlatformIds) = EvaluateProvidersAndTodos(
                        allPlatformDocs,
                        curAgg.PlatformStatsById,
                        config,
                        nowUtc,
                        callerDisplayNames);

                    var todoCandidates = new List<OverviewTodoCandidate>(providerTodos);
                    var openAlertDocs = await openAlertDocsTask;
                    foreach (var alertDoc in openAlertDocs)
                    {
                        var targetType = alertDoc.GetStringOrEmpty("TargetType");
                        var targetId = alertDoc.GetStringOrEmpty("TargetId");
                        if (targetType == "platform" && alertedPlatformIds.Contains(targetId))
                            continue;

                        var targetName = alertDoc.AsNullableString("TargetName")?.Trim();
                        if (string.IsNullOrWhiteSpace(targetName)) targetName = targetId;
                        var kind = alertDoc.GetStringOrEmpty("Kind");
                        var consecutive = alertDoc.AsNullableLong("ConsecutiveFailures") ?? 2L;
                        var reasonText = alertDoc.AsNullableString("Text")?.Trim() ?? "健康探测未通过";
                        var updatedAt = alertDoc.AsNullableUtcDateTime("UpdatedAt");
                        var actionUrl = targetType == "model"
                            ? $"/models?open={Uri.EscapeDataString(targetId)}&tab=test"
                            : targetType == "exchange"
                                ? "/platforms?view=exchange&kind=exchange"
                                : $"/platforms?open=replace-{Uri.EscapeDataString(targetId)}";
                        var alertTitle = kind == "model-probe"
                            ? $"{targetName} 定时探测连续失败"
                            : $"{targetName} 密钥巡检连续失败";

                        todoCandidates.Add(new OverviewTodoCandidate(
                            Tone: "err",
                            CategoryOrder: 1,
                            ImpactScore: Math.Max(60L, consecutive * 20L),
                            Title: alertTitle,
                            Desc: $"连续 {consecutive} 次未通过：{reasonText}",
                            When: OverviewConsolePolicy.FormatRelativeWhen(updatedAt, nowUtc),
                            To: actionUrl));
                    }

                    var failureTodo = EvaluateFailureOrRateLimitTodo(
                        curAgg.Total,
                        curAgg.PlatformStatsById,
                        alertedPlatformIds,
                        nowUtc,
                        callerDisplayNames);
                    if (failureTodo is not null)
                        todoCandidates.Add(failureTodo);

                    var enabledUnpricedModels = allModelDocs.Count(d =>
                    {
                        var enabled = d.AsNullableBool("Enabled") ?? true;
                        if (!enabled) return false;
                        var inputPrice = d.AsNullableDecimal("InputPricePerMillion");
                        var outputPrice = d.AsNullableDecimal("OutputPricePerMillion");
                        var pricePerCall = d.AsNullableDecimal("PricePerCall");
                        var currency = PricingPolicy.NormalizeCurrency(d.AsNullableString("PriceCurrency"));
                        return !PricingPolicy.IsBillable(inputPrice, outputPrice, pricePerCall, currency);
                    });
                    if (enabledUnpricedModels > 0)
                    {
                        string unpricedDesc;
                        if (curAgg.Total > 0 && curAgg.UnpricedCount > 0)
                        {
                            var unpricedPct = Math.Clamp(
                                (int)Math.Round(curAgg.UnpricedCount * 100m / curAgg.Total, MidpointRounding.AwayFromZero),
                                1,
                                100);
                            unpricedDesc = $"{unpricedPct}% 的调用费用无法估算";
                        }
                        else
                        {
                            unpricedDesc = "调用这些型号时无法估算费用与计入预算";
                        }

                        todoCandidates.Add(new OverviewTodoCandidate(
                            Tone: "warn",
                            CategoryOrder: 3,
                            ImpactScore: Math.Max(enabledUnpricedModels, curAgg.UnpricedCount),
                            Title: $"{enabledUnpricedModels} 个启用型号未定价",
                            Desc: unpricedDesc,
                            When: "持续",
                            To: "/models?status=unpriced"));
                    }

                    if (isInternalTenant)
                    {
                        var cutoverPolicy = await cutoverPolicyTask;
                        var cutoverStatus = cutoverPolicy?.AsNullableString("Status")?.Trim().ToLowerInvariant() ?? "observing";
                        if (cutoverStatus != "revoked")
                        {
                            var usageDocs = await usageDocsTask;
                            if (cutoverPolicy is not null || usageDocs.Count > 0)
                            {
                                var callerCount = usageDocs
                                    .Select(u => u.AsNullableString("AppCallerCode")?.Trim())
                                    .Where(x => !string.IsNullOrWhiteSpace(x))
                                    .Distinct(StringComparer.OrdinalIgnoreCase)
                                    .Count();
                                var hasDeadline = cutoverPolicy?.AsNullableUtcDateTime("DeadlineAt") is not null;
                                var latestSeen = usageDocs
                                    .Select(u => u.AsNullableUtcDateTime("LastSeenAt"))
                                    .FirstOrDefault(x => x is not null);

                                var title = usageDocs.Count > 0 ? "旧共享密钥仍在使用" : "旧共享密钥待收口";
                                var desc = callerCount > 0
                                    ? $"{callerCount} 个调用方未迁移，{(hasDeadline ? "请按撤销计划推进切换" : "尚未设置撤销时间")}"
                                    : (hasDeadline ? "已进入收口阶段，请核对替代密钥观测进度" : "尚未设置撤销时间，请尽快完成收口");

                                todoCandidates.Add(new OverviewTodoCandidate(
                                    Tone: "warn",
                                    CategoryOrder: 4,
                                    ImpactScore: Math.Max(1, callerCount),
                                    Title: title,
                                    Desc: desc,
                                    When: latestSeen is not null ? OverviewConsolePolicy.FormatRelativeWhen(latestSeen, nowUtc) : "待收口",
                                    To: "/service-keys"));
                            }
                        }
                    }

                    var recentAnomalyAcc = new FailureDiagnosisPolicy.StreamingAnomalyWindow(
                        nowUtc,
                        windowMinutes: 10,
                        minFailures: 5,
                        minFailureRatePercent: 15,
                        includeBusinessInput: false);
                    foreach (var doc in anomalyDocs)
                    {
                        if (OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                                doc.AsNullableBool("IsHealthProbe"),
                                doc.AsNullableString("RequestPurpose")))
                        {
                            continue;
                        }
                        if (doc.AsNullableUtcDateTime("StartedAt") is not { } startedUtc) continue;
                        var callerCode = doc.AsNullableString("AppCallerCode")?.Trim() ?? string.Empty;
                        var callerDisp = doc.AsNullableString("AppCallerCodeDisplayName")?.Trim();
                        if ((string.IsNullOrWhiteSpace(callerDisp) || string.Equals(callerDisp, callerCode, StringComparison.OrdinalIgnoreCase))
                            && !string.IsNullOrWhiteSpace(callerCode)
                            && callerDisplayNames.TryGetValue(callerCode, out var mappedDisp))
                        {
                            callerDisp = mappedDisp;
                        }
                        var status = doc.GetStringOrEmpty("Status").Trim().ToLowerInvariant();
                        recentAnomalyAcc.Add(new AnomalySample(
                            StartedAtUtc: startedUtc,
                            CallerCode: callerCode,
                            CallerDisplayName: string.IsNullOrWhiteSpace(callerDisp) ? callerCode : callerDisp,
                            IsFailed: status == "failed",
                            Provider: doc.AsNullableString("Provider"),
                            StatusCode: doc.AsNullableInt("StatusCode"),
                            Error: doc.AsNullableString("Error"),
                            IsFallback: doc.AsNullableBool("IsFallback") == true));
                    }

                    var anomalyClusters = recentAnomalyAcc.Build();
                    OverviewAnomalyBannerDto? anomalyBanner = null;
                    if (anomalyClusters.Count > 0)
                    {
                        var top = anomalyClusters[0];
                        anomalyBanner = new OverviewAnomalyBannerDto(
                            ClusterKey: top.ClusterKey,
                            CallerCode: top.CallerCode,
                            CallerDisplayName: top.CallerDisplayName,
                            CauseCode: top.CauseCode,
                            ShortLabel: top.ShortLabel,
                            OwnerLabel: top.OwnerLabel,
                            OwnerTone: top.OwnerTone,
                            FailureCount: top.FailureCount,
                            WindowMinutes: top.WindowMinutes,
                            FailureRatePercent: top.FailureRatePercent,
                            Headline: top.Headline,
                            Detail: top.Detail,
                            LogsHref: top.LogsHref,
                            ActionLabel: top.ActionLabel,
                            ActionTo: top.ActionTo);

                        todoCandidates.Add(new OverviewTodoCandidate(
                            Tone: top.OwnerTone == "err" ? "err" : "warn",
                            CategoryOrder: 0,
                            ImpactScore: Math.Max(100L, top.FailureCount * 25L),
                            Title: $"「{top.CallerDisplayName}」近 {top.WindowMinutes} 分钟连续失败 {top.FailureCount} 次",
                            Desc: $"{top.ShortLabel} · 点此查看白话原因",
                            When: OverviewConsolePolicy.FormatRelativeWhen(top.LatestAtUtc, nowUtc),
                            To: top.LogsHref));
                    }

                    var todos = OverviewConsolePolicy.SelectTopTodos(todoCandidates, maxItems: 3);
                    var gatewayOk = totalUnhealthyUpstreams == 0;
                    var statusText = gatewayOk ? "网关运行正常" : $"{totalUnhealthyUpstreams} 个上游需处理";
                    var versionText = FormatVersion(gitCommit);

                    var health = new OverviewHealthDto(
                        StatusText: statusText,
                        Ok: gatewayOk,
                        LatencyMs: latencyMs,
                        Version: versionText,
                        Upstreams: upstreams);

                    return new OverviewConsoleResponseDto(
                        Range: spec.Range,
                        TenantName: access.TenantName,
                        From: ((DateTime?)currentFromUtc).ToIso() ?? string.Empty,
                        To: ((DateTime?)nowUtc).ToIso() ?? string.Empty,
                        AxisLabels: axisLabels,
                        CanReadRecentRequests: canReadRecentRequests,
                        Kpis: kpis,
                        Traffic: traffic,
                        Todos: todos,
                        Recent: recent,
                        Distribution: distribution,
                        Trust: trust,
                        Health: health,
                        AnomalyBanner: anomalyBanner);
                },
                ct);

            sw.Stop();
            http.Response.Headers["X-Overview-Duration-Ms"] = sw.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            http.Response.Headers["X-Overview-Cache"] = cacheStatus;
            return Results.Json(ApiEnvelope<OverviewConsoleResponseDto>.Ok(response), jsonOptions);
        }).RequireAuthorization("UsageRead");

        app.MapGet("/gw/overview/console/bucket-detail", async (HttpContext http, string? from, string? to) =>
        {
            if (!TryParseUtcInstant(from, out var fromUtc) || !TryParseUtcInstant(to, out var toUtc))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_RANGE", "from 与 to 必须是有效的 ISO UTC 时间"),
                    jsonOptions,
                    statusCode: 400);
            }

            if (toUtc <= fromUtc || toUtc - fromUtc > TimeSpan.FromDays(MaxBucketDetailDays))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_RANGE", $"时段范围必须大于 0 且不超过 {MaxBucketDetailDays} 天"),
                    jsonOptions,
                    statusCode: 400);
            }

            var filter = TenantAccess.FilterTeamScope(http, BuildOverviewBusinessLogFilter(fromUtc, toUtc));
            var pipeline = BuildBucketDetailPipeline(filter);
            var facetDoc = await logs.Aggregate<BsonDocument>(pipeline, new AggregateOptions { AllowDiskUse = true })
                .FirstAsync(http.RequestAborted);
            var detail = ParseBucketDetailResult(facetDoc, fromUtc, toUtc);
            if (detail.TopCallers.Count > 0)
            {
                var callerNames = await LogAppCallerNames.ResolveDisplayNamesAsync(
                    http,
                    detail.TopCallers.Select(c => c.Key),
                    gatewayDatabase,
                    mapDatabase,
                    internalTenantId,
                    http.RequestAborted);
                if (callerNames.Count > 0)
                {
                    detail = detail with
                    {
                        TopCallers = detail.TopCallers
                            .Select(c => callerNames.TryGetValue(c.Key, out var disp) ? c with { Label = disp } : c)
                            .ToList(),
                    };
                }
            }
            return Results.Json(ApiEnvelope<OverviewBucketDetailDto>.Ok(detail), jsonOptions);
        }).RequireAuthorization("UsageRead");
    }

    private static bool TryParseUtcInstant(string? raw, out DateTime utc)
    {
        if (string.IsNullOrWhiteSpace(raw)
            || !DateTimeOffset.TryParse(
                raw.Trim(),
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var parsed))
        {
            utc = default;
            return false;
        }
        utc = parsed.UtcDateTime;
        return true;
    }

    private static FilterDefinition<BsonDocument> BuildTeamScopeFilter(TenantAccessContext access, bool isTenantWideRole)
    {
        var fb = Builders<BsonDocument>.Filter;
        var tenantFilter = fb.Eq("TenantId", access.TenantId);
        if (isTenantWideRole) return tenantFilter;

        var scopes = new List<FilterDefinition<BsonDocument>>();
        if (access.TeamIds.Count > 0)
            scopes.Add(fb.In("TeamId", access.TeamIds));

        var ownUserIds = new[] { access.UserId, access.ExternalUserId }
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        if (ownUserIds.Length > 0)
            scopes.Add(fb.In("UserId", ownUserIds));

        var scopeFilter = scopes.Count == 1 ? scopes[0] : fb.Or(scopes);
        return fb.And(tenantFilter, scopeFilter);
    }

    private static BsonDocument RenderFilter(FilterDefinition<BsonDocument> filter)
    {
        var registry = MongoDB.Bson.Serialization.BsonSerializer.SerializerRegistry;
        return filter.Render(new RenderArgs<BsonDocument>(registry.GetSerializer<BsonDocument>(), registry));
    }

    private static FilterDefinition<BsonDocument> BuildOverviewBusinessLogFilter(DateTime fromUtc, DateTime toUtc)
    {
        var fb = Builders<BsonDocument>.Filter;
        var legacyOp = fb.Or(
            fb.Exists("Operation", false),
            fb.Eq("Operation", BsonNull.Value));
        var legacyBusiness = fb.And(
            legacyOp,
            fb.Ne("IsHealthProbe", true),
            fb.Or(
                fb.Ne("RequestType", "video-gen"),
                fb.Nin("HttpMethod", new[] { "GET", "DELETE" })));
        var businessOp = fb.Or(
            fb.In("Operation", new[] { "invoke", "submit" }),
            legacyBusiness);

        return fb.And(
            fb.Gte("StartedAt", fromUtc),
            fb.Lt("StartedAt", toUtc),
            fb.Not(LogTraceQuery.LegacySummary),
            fb.Ne("IsHealthProbe", true),
            fb.Nin("RequestPurpose", OverviewConsolePolicy.ExcludedRequestPurposes),
            businessOp);
    }

    private static BsonDocument BuildBucketIndexExpression(DateTime fromUtc, DateTime toUtc, int bucketCount)
    {
        if (bucketCount <= 1) return new BsonDocument("$literal", 0);
        var totalMs = Math.Max(1.0, (toUtc - fromUtc).TotalMilliseconds);
        return new BsonDocument("$max", new BsonArray
        {
            0,
            new BsonDocument("$min", new BsonArray
            {
                bucketCount - 1,
                new BsonDocument("$toInt", new BsonDocument("$floor", new BsonDocument("$divide", new BsonArray
                {
                    new BsonDocument("$multiply", new BsonArray
                    {
                        new BsonDocument("$subtract", new BsonArray { "$StartedAt", new BsonDateTime(fromUtc) }),
                        bucketCount,
                    }),
                    totalMs,
                }))),
            }),
        });
    }

    private static BsonDocument[] BuildNormalizeStages(
        OverviewRangeSpec? spec,
        DateTime fromUtc,
        DateTime toUtc,
        bool includeCny = false)
    {
        var set1 = BsonDocument.Parse("""
            {
              "ovStatus": { "$toLower": { "$trim": { "input": { "$convert": { "input": "$Status", "to": "string", "onError": "", "onNull": "" } } } } },
              "ovStatusCode": { "$convert": { "input": "$StatusCode", "to": "int", "onError": null, "onNull": null } },
              "ovDur": { "$convert": { "input": "$DurationMs", "to": "long", "onError": null, "onNull": null } },
              "ovInTok": { "$max": [0, { "$convert": { "input": "$InputTokens", "to": "long", "onError": 0, "onNull": 0 } }] },
              "ovOutTok": { "$max": [0, { "$convert": { "input": "$OutputTokens", "to": "long", "onError": 0, "onNull": 0 } }] },
              "ovCacheReadTok": { "$max": [0, { "$convert": { "input": "$CacheReadInputTokens", "to": "long", "onError": 0, "onNull": 0 } }] },
              "ovInputPrice": { "$convert": { "input": "$InputPricePerMillion", "to": "decimal", "onError": null, "onNull": null } },
              "ovOutputPrice": { "$convert": { "input": "$OutputPricePerMillion", "to": "decimal", "onError": null, "onNull": null } },
              "ovEstCost": { "$convert": { "input": "$EstimatedCost", "to": "decimal", "onError": null, "onNull": null } },
              "ovEstUsd": { "$convert": { "input": "$EstimatedCostUsd", "to": "decimal", "onError": null, "onNull": null } },
              "ovCacheReadCost": { "$convert": { "input": "$EstimatedCacheReadCost", "to": "decimal", "onError": null, "onNull": null } },
              "ovEstCurr": { "$toUpper": { "$trim": { "input": { "$convert": { "input": "$EstimatedCostCurrency", "to": "string", "onError": "", "onNull": "" } } } } },
              "ovRawCostStatus": { "$toLower": { "$trim": { "input": { "$convert": { "input": "$CostStatus", "to": "string", "onError": "", "onNull": "" } } } } },
              "ovReconciled": { "$eq": [{ "$toLower": { "$trim": { "input": { "$convert": { "input": "$ReconciliationStatus", "to": "string", "onError": "", "onNull": "" } } } } }, "reconciled"] },
              "ovUserTrim": { "$trim": { "input": { "$convert": { "input": "$UserId", "to": "string", "onError": "", "onNull": "" } } } },
              "ovCallerTrim": { "$trim": { "input": { "$convert": { "input": "$AppCallerCode", "to": "string", "onError": "", "onNull": "" } } } },
              "ovPlatformId": { "$trim": { "input": { "$convert": { "input": "$PlatformId", "to": "string", "onError": "", "onNull": "" } } } },
              "ovPlatformName": { "$trim": { "input": { "$convert": { "input": { "$ifNull": ["$PlatformName", "$Provider"] }, "to": "string", "onError": "", "onNull": "" } } } },
              "ovServiceKeyId": { "$trim": { "input": { "$convert": { "input": "$ServiceKeyId", "to": "string", "onError": "", "onNull": "" } } } },
              "ovServiceKeyPrefix": { "$trim": { "input": { "$convert": { "input": "$ServiceKeyPrefix", "to": "string", "onError": "", "onNull": "" } } } },
              "ovModel": { "$let": {
                "vars": {
                  "isDoubao": { "$and": [{ "$eq": ["$RequestType", "tts"] }, { "$eq": ["$ExchangeTransformerType", "doubao-tts"] }] },
                  "rawModel": { "$trim": { "input": { "$convert": { "input": "$Model", "to": "string", "onError": "", "onNull": "" } } } },
                  "pubModel": { "$trim": { "input": { "$convert": { "input": "$LogicalModelPublicId", "to": "string", "onError": "", "onNull": "" } } } }
                },
                "in": { "$let": {
                  "vars": {
                    "resolved": { "$cond": [
                      { "$and": ["$$isDoubao", { "$eq": ["$$rawModel", "doubao-tts-1.0"] }] },
                      "seed-tts-1.0",
                      "$$rawModel"
                    ] }
                  },
                  "in": { "$cond": [
                    { "$gt": [{ "$strLenCP": "$$resolved" }, 0] },
                    "$$resolved",
                    { "$cond": [
                      "$$isDoubao",
                      null,
                      { "$cond": [{ "$gt": [{ "$strLenCP": "$$pubModel" }, 0] }, "$$pubModel", null] }
                    ] }
                  ] }
                } }
              } }
            }
            """);

        var set2 = BsonDocument.Parse("""
            {
              "ovIsOk": { "$eq": ["$ovStatus", "succeeded"] },
              "ovIsErr": { "$eq": ["$ovStatus", "failed"] },
              "ovTotalTok": { "$add": ["$ovInTok", "$ovOutTok"] },
              "ovUserKey": { "$cond": [{ "$gt": [{ "$strLenCP": "$ovUserTrim" }, 0] }, { "$toLower": "$ovUserTrim" }, null] },
              "ovCaller": { "$cond": [{ "$gt": [{ "$strLenCP": "$ovCallerTrim" }, 0] }, "$ovCallerTrim", null] },
              "ovCallerKey": { "$cond": [{ "$gt": [{ "$strLenCP": "$ovCallerTrim" }, 0] }, { "$toLower": "$ovCallerTrim" }, null] },
              "ovModelKey": { "$cond": [{ "$ne": ["$ovModel", null] }, { "$toLower": "$ovModel" }, null] },
              "ovCostStatus": { "$switch": {
                "branches": [
                  { "case": { "$in": ["$ovRawCostStatus", ["priced", "unpriced", "stale_currency", "no_usage"]] }, "then": "$ovRawCostStatus" },
                  { "case": { "$and": [{ "$lte": ["$ovInTok", 0] }, { "$lte": ["$ovOutTok", 0] }, { "$eq": ["$ovEstCost", null] }] }, "then": "no_usage" },
                  { "case": { "$or": [
                    { "$and": [{ "$gt": ["$ovInTok", 0] }, { "$eq": ["$ovInputPrice", null] }] },
                    { "$and": [{ "$gt": ["$ovOutTok", 0] }, { "$eq": ["$ovOutputPrice", null] }] },
                    { "$eq": ["$ovEstCost", null] }
                  ] }, "then": "unpriced" }
                ],
                "default": { "$cond": [{ "$eq": ["$ovEstCurr", "USD"] }, "priced", "stale_currency"] }
              } },
              "ovDurBucket": { "$cond": [
                { "$and": [{ "$ne": ["$ovDur", null] }, { "$gte": ["$ovDur", 0] }] },
                { "$switch": {
                  "branches": [
                    { "case": { "$lt": ["$ovDur", 10000] }, "then": { "$toLong": { "$multiply": [{ "$floor": { "$divide": ["$ovDur", 10] } }, 10] } } },
                    { "case": { "$lt": ["$ovDur", 60000] }, "then": { "$toLong": { "$multiply": [{ "$floor": { "$divide": ["$ovDur", 50] } }, 50] } } },
                    { "case": { "$lt": ["$ovDur", 300000] }, "then": { "$toLong": { "$multiply": [{ "$floor": { "$divide": ["$ovDur", 250] } }, 250] } } }
                  ],
                  "default": { "$toLong": { "$multiply": [{ "$floor": { "$divide": ["$ovDur", 1000] } }, 1000] } }
                } },
                null
              ] }
            }
            """);
        if (spec is not null)
        {
            set2["ovSparkIdx"] = BuildBucketIndexExpression(fromUtc, toUtc, spec.SparkBuckets);
            set2["ovTrafficIdx"] = BuildBucketIndexExpression(fromUtc, toUtc, spec.TrafficBuckets);
        }

        var set3 = BsonDocument.Parse("""
            {
              "ovUsd": { "$cond": [
                { "$eq": ["$ovCostStatus", "priced"] },
                { "$ifNull": ["$ovEstUsd", { "$cond": [{ "$eq": ["$ovEstCurr", "USD"] }, "$ovEstCost", null] }] },
                null
              ] },
              "ovCacheSavings": { "$cond": [
                { "$and": [
                  { "$eq": ["$ovCostStatus", "priced"] },
                  { "$gt": ["$ovCacheReadTok", 0] },
                  { "$ne": ["$ovCacheReadCost", null] },
                  { "$ne": ["$ovInputPrice", null] }
                ] },
                { "$max": [
                  NumberDecimal("0"),
                  { "$subtract": [
                    { "$divide": [{ "$multiply": [{ "$toDecimal": "$ovCacheReadTok" }, "$ovInputPrice"] }, NumberDecimal("1000000")] },
                    "$ovCacheReadCost"
                  ] }
                ] },
                NumberDecimal("0")
              ] }
            }
            """);
        if (includeCny)
        {
            set3["ovCny"] = BsonDocument.Parse("""
                { "$cond": [
                  { "$and": [{ "$eq": ["$ovCostStatus", "priced"] }, { "$eq": ["$ovEstCurr", "CNY"] }] },
                  "$ovEstCost",
                  null
                ] }
                """);
        }

        return
        [
            new BsonDocument("$set", set1),
            new BsonDocument("$set", set2),
            new BsonDocument("$set", set3),
        ];
    }

    public static BsonDocument[] BuildCurrentWindowPipeline(
        FilterDefinition<BsonDocument> filter,
        OverviewRangeSpec spec,
        DateTime fromUtc,
        DateTime toUtc)
    {
        var stages = new List<BsonDocument>
        {
            new("$match", RenderFilter(filter)),
            OverviewPreProjectStage,
            ExcludePurposeExprStage,
            GatewaySpend.WithSpend(),
            GatewaySpend.ForUsdSummary(),
        };
        stages.AddRange(BuildNormalizeStages(spec, fromUtc, toUtc));
        stages.Add(BsonDocument.Parse("""
            { "$facet": {
              "totals": [
                { "$group": {
                  "_id": null,
                  "total": { "$sum": 1 },
                  "succeeded": { "$sum": { "$cond": ["$ovIsOk", 1, 0] } },
                  "tokens": { "$sum": "$ovTotalTok" },
                  "cacheSavings": { "$sum": "$ovCacheSavings" },
                  "pricedCount": { "$sum": { "$cond": [{ "$eq": ["$ovCostStatus", "priced"] }, 1, 0] } },
                  "usd": { "$sum": { "$ifNull": ["$ovUsd", NumberDecimal("0")] } },
                  "unpricedCount": { "$sum": { "$cond": [{ "$in": ["$ovCostStatus", ["unpriced", "stale_currency"]] }, 1, 0] } },
                  "unreconciledCount": { "$sum": { "$cond": ["$ovReconciled", 0, 1] } }
                } }
              ],
              "spark": [
                { "$group": {
                  "_id": "$ovSparkIdx",
                  "total": { "$sum": 1 },
                  "succeeded": { "$sum": { "$cond": ["$ovIsOk", 1, 0] } },
                  "tokens": { "$sum": "$ovTotalTok" },
                  "usd": { "$sum": { "$ifNull": ["$ovUsd", NumberDecimal("0")] } }
                } }
              ],
              "sparkUsers": [
                { "$match": { "ovUserKey": { "$ne": null } } },
                { "$group": { "_id": { "b": "$ovSparkIdx", "u": "$ovUserKey" } } },
                { "$group": { "_id": "$_id.b", "count": { "$sum": 1 } } }
              ],
              "sparkDur": [
                { "$match": { "ovDurBucket": { "$ne": null } } },
                { "$group": { "_id": { "b": "$ovSparkIdx", "d": "$ovDurBucket" }, "n": { "$sum": 1 } } }
              ],
              "traffic": [
                { "$group": {
                  "_id": "$ovTrafficIdx",
                  "ok": { "$sum": { "$cond": ["$ovIsOk", 1, 0] } },
                  "err": { "$sum": { "$cond": ["$ovIsErr", 1, 0] } }
                } }
              ],
              "callers": [
                { "$match": { "ovCallerKey": { "$ne": null } } },
                { "$group": { "_id": "$ovCallerKey", "label": { "$first": "$ovCaller" }, "count": { "$sum": 1 } } }
              ],
              "models": [
                { "$match": { "ovModelKey": { "$ne": null } } },
                { "$group": { "_id": "$ovModelKey", "label": { "$first": "$ovModel" }, "count": { "$sum": 1 } } }
              ],
              "identities": [
                { "$match": { "ovUserKey": { "$ne": null } } },
                { "$group": { "_id": "$ovUserKey", "count": { "$sum": 1 } } }
              ],
              "keys": [
                { "$group": { "_id": { "id": "$ovServiceKeyId", "pfx": "$ovServiceKeyPrefix" }, "count": { "$sum": 1 } } }
              ],
              "platforms": [
                { "$group": {
                  "_id": "$ovPlatformId",
                  "totalCalls": { "$sum": 1 },
                  "failedCalls": { "$sum": { "$cond": ["$ovIsErr", 1, 0] } },
                  "rateLimitedCalls": { "$sum": { "$cond": [{ "$and": ["$ovIsErr", { "$eq": ["$ovStatusCode", 429] }] }, 1, 0] } },
                  "latestFailedAt": { "$max": { "$cond": ["$ovIsErr", "$StartedAt", null] } }
                } }
              ],
              "platformFailedCallers": [
                { "$match": { "ovIsErr": true, "ovCallerKey": { "$ne": null } } },
                { "$group": { "_id": { "p": "$ovPlatformId", "c": "$ovCallerKey" }, "label": { "$first": "$ovCaller" }, "count": { "$sum": 1 } } }
              ],
              "platformRateLimitedNames": [
                { "$match": { "ovIsErr": true, "ovStatusCode": 429, "ovPlatformName": { "$ne": "" } } },
                { "$group": { "_id": { "p": "$ovPlatformId", "n": "$ovPlatformName" }, "count": { "$sum": 1 } } }
              ]
            } }
            """));
        return stages.ToArray();
    }

    public static BsonDocument[] BuildPrevWindowPipeline(
        FilterDefinition<BsonDocument> filter,
        DateTime fromUtc,
        DateTime toUtc)
    {
        var stages = new List<BsonDocument>
        {
            new("$match", RenderFilter(filter)),
            OverviewPreProjectStage,
            ExcludePurposeExprStage,
            GatewaySpend.WithSpend(),
            GatewaySpend.ForUsdSummary(),
        };
        stages.AddRange(BuildNormalizeStages(spec: null, fromUtc, toUtc));
        stages.Add(BsonDocument.Parse("""
            { "$facet": {
              "totals": [
                { "$group": {
                  "_id": null,
                  "total": { "$sum": 1 },
                  "succeeded": { "$sum": { "$cond": ["$ovIsOk", 1, 0] } },
                  "tokens": { "$sum": "$ovTotalTok" },
                  "pricedCount": { "$sum": { "$cond": [{ "$and": [{ "$eq": ["$ovCostStatus", "priced"] }, { "$ne": ["$ovUsd", null] }] }, 1, 0] } },
                  "usd": { "$sum": { "$cond": [{ "$and": [{ "$eq": ["$ovCostStatus", "priced"] }, { "$ne": ["$ovUsd", null] }] }, "$ovUsd", NumberDecimal("0")] } }
                } }
              ],
              "identities": [
                { "$match": { "ovUserKey": { "$ne": null } } },
                { "$group": { "_id": "$ovUserKey" } },
                { "$count": "n" }
              ],
              "durations": [
                { "$match": { "ovDurBucket": { "$ne": null } } },
                { "$group": { "_id": "$ovDurBucket", "n": { "$sum": 1 } } }
              ]
            } }
            """));
        return stages.ToArray();
    }

    public static BsonDocument[] BuildBucketDetailPipeline(FilterDefinition<BsonDocument> filter)
    {
        var stages = new List<BsonDocument>
        {
            new("$match", RenderFilter(filter)),
            OverviewPreProjectStage,
            ExcludePurposeExprStage,
            GatewaySpend.WithSpend(),
            GatewaySpend.ForCurrencySummary(),
        };
        stages.AddRange(BuildNormalizeStages(spec: null, DateTime.UnixEpoch, DateTime.UnixEpoch.AddSeconds(1), includeCny: true));
        stages.Add(BsonDocument.Parse("""
            { "$facet": {
              "totals": [
                { "$group": {
                  "_id": null,
                  "total": { "$sum": 1 },
                  "succeeded": { "$sum": { "$cond": ["$ovIsOk", 1, 0] } },
                  "failed": { "$sum": { "$cond": ["$ovIsErr", 1, 0] } },
                  "usd": { "$sum": { "$ifNull": ["$ovUsd", NumberDecimal("0")] } },
                  "usdPriced": { "$sum": { "$cond": [{ "$ne": ["$ovUsd", null] }, 1, 0] } },
                  "cny": { "$sum": { "$ifNull": ["$ovCny", NumberDecimal("0")] } },
                  "cnyPriced": { "$sum": { "$cond": [{ "$ne": ["$ovCny", null] }, 1, 0] } }
                } }
              ],
              "callers": [
                { "$group": {
                  "_id": { "$ifNull": ["$ovCallerKey", "__unnamed__"] },
                  "label": { "$first": { "$ifNull": ["$ovCaller", "未声明调用方"] } },
                  "requests": { "$sum": 1 },
                  "failed": { "$sum": { "$cond": ["$ovIsErr", 1, 0] } },
                  "usd": { "$sum": { "$ifNull": ["$ovUsd", NumberDecimal("0")] } },
                  "usdPriced": { "$sum": { "$cond": [{ "$ne": ["$ovUsd", null] }, 1, 0] } },
                  "cny": { "$sum": { "$ifNull": ["$ovCny", NumberDecimal("0")] } },
                  "cnyPriced": { "$sum": { "$cond": [{ "$ne": ["$ovCny", null] }, 1, 0] } }
                } },
                { "$sort": { "usd": -1, "cny": -1, "requests": -1, "_id": 1 } },
                { "$limit": 5 }
              ],
              "models": [
                { "$group": {
                  "_id": { "$ifNull": ["$ovModelKey", "__unknown__"] },
                  "label": { "$first": { "$ifNull": ["$ovModel", "未知型号"] } },
                  "requests": { "$sum": 1 },
                  "failed": { "$sum": { "$cond": ["$ovIsErr", 1, 0] } },
                  "usd": { "$sum": { "$ifNull": ["$ovUsd", NumberDecimal("0")] } },
                  "usdPriced": { "$sum": { "$cond": [{ "$ne": ["$ovUsd", null] }, 1, 0] } },
                  "cny": { "$sum": { "$ifNull": ["$ovCny", NumberDecimal("0")] } },
                  "cnyPriced": { "$sum": { "$cond": [{ "$ne": ["$ovCny", null] }, 1, 0] } }
                } },
                { "$sort": { "usd": -1, "cny": -1, "requests": -1, "_id": 1 } },
                { "$limit": 5 }
              ],
              "failures": [
                { "$match": { "ovIsErr": true } },
                { "$group": { "_id": "$ovStatusCode", "count": { "$sum": 1 } } },
                { "$sort": { "count": -1, "_id": 1 } },
                { "$limit": 6 }
              ]
            } }
            """));
        return stages.ToArray();
    }

    public static OverviewBucketDetailDto ParseBucketDetailResult(BsonDocument facetDoc, DateTime fromUtc, DateTime toUtc)
    {
        var totals = facetDoc.GetValue("totals", new BsonArray()).AsBsonArray.FirstOrDefault()?.AsBsonDocument;
        var total = totals?.AsNullableLong("total") ?? 0L;
        var succeeded = totals?.AsNullableLong("succeeded") ?? 0L;
        var failed = totals?.AsNullableLong("failed") ?? 0L;
        var other = Math.Max(0L, total - succeeded - failed);

        var usdPriced = totals?.AsNullableLong("usdPriced") ?? 0L;
        var cnyPriced = totals?.AsNullableLong("cnyPriced") ?? 0L;
        var costs = new List<OverviewBucketCostDto>(2);
        if (usdPriced > 0)
            costs.Add(new OverviewBucketCostDto("USD", totals?.AsNullableDecimal("usd") ?? 0m, usdPriced));
        if (cnyPriced > 0)
            costs.Add(new OverviewBucketCostDto("CNY", totals?.AsNullableDecimal("cny") ?? 0m, cnyPriced));

        static List<OverviewBucketRankItemDto> ParseRanks(BsonDocument root, string field)
        {
            var list = new List<OverviewBucketRankItemDto>();
            foreach (var v in root.GetValue(field, new BsonArray()).AsBsonArray)
            {
                if (!v.IsBsonDocument) continue;
                var d = v.AsBsonDocument;
                var usdCount = d.AsNullableLong("usdPriced") ?? 0L;
                var cnyCount = d.AsNullableLong("cnyPriced") ?? 0L;
                list.Add(new OverviewBucketRankItemDto(
                    Key: d.GetStringOrEmpty("_id"),
                    Label: d.GetStringOrEmpty("label"),
                    Requests: d.AsNullableLong("requests") ?? 0L,
                    Failed: d.AsNullableLong("failed") ?? 0L,
                    CostUsd: usdCount > 0 ? d.AsNullableDecimal("usd") ?? 0m : null,
                    CostCny: cnyCount > 0 ? d.AsNullableDecimal("cny") ?? 0m : null));
            }
            return list;
        }

        var failureReasons = new List<OverviewBucketStatusCodeDto>();
        foreach (var v in facetDoc.GetValue("failures", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var statusCode = d.AsNullableInt("_id");
            var code = statusCode.HasValue ? statusCode.Value.ToString(CultureInfo.InvariantCulture) : "unknown";
            var label = OverviewConsolePolicy.FormatResultPhrase("failed", statusCode);
            failureReasons.Add(new OverviewBucketStatusCodeDto(code, label, d.AsNullableLong("count") ?? 0L));
        }

        return new OverviewBucketDetailDto(
            From: ((DateTime?)fromUtc).ToIso() ?? string.Empty,
            To: ((DateTime?)toUtc).ToIso() ?? string.Empty,
            TotalRequests: total,
            SucceededRequests: succeeded,
            FailedRequests: failed,
            OtherRequests: other,
            Costs: costs,
            TopCallers: ParseRanks(facetDoc, "callers"),
            TopModels: ParseRanks(facetDoc, "models"),
            FailureReasons: failureReasons);
    }

    public sealed class PlatformWindowStats
    {
        public long TotalCalls { get; set; }
        public long FailedCalls { get; set; }
        public long RateLimitedCalls { get; set; }
        public DateTime? LatestFailedAt { get; set; }
        public Dictionary<string, long> FailedCallerCounts { get; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, long> RateLimitedPlatformNames { get; } = new(StringComparer.OrdinalIgnoreCase);
    }

    public sealed class PrevWindowSummary
    {
        public long Total { get; init; }
        public long Succeeded { get; init; }
        public long Tokens { get; init; }
        public int PricedCount { get; init; }
        public decimal Usd { get; init; }
        public int IdentityCount { get; init; }
        public long? P95Ms { get; init; }
    }

    public sealed class CurrentWindowSummary
    {
        private readonly long[] _sparkTotal;
        private readonly long[] _sparkSucceeded;
        private readonly long[] _sparkTokens;
        private readonly decimal[] _sparkUsd;
        private readonly long[] _sparkUserCounts;
        private readonly long?[] _sparkP95Ms;
        private readonly long[] _trafficOk;
        private readonly long[] _trafficErr;
        private readonly List<(string Key, string Label, long Count)> _callerGroups;
        private readonly List<(string Key, string Label, long Count)> _modelGroups;
        private readonly List<(string Key, string Label, long Count)> _identityGroups;
        private readonly List<(string Key, string Label, long Count)> _keyGroups;

        public long Total { get; }
        public long Succeeded { get; }
        public long Tokens { get; }
        public decimal CacheSavings { get; }
        public long PricedCount { get; }
        public decimal Usd { get; }
        public long UnpricedCount { get; }
        public long UnreconciledCount { get; }
        public int IdentityCount { get; }
        public int CallerCount { get; }
        public long? P95Ms { get; }
        public Dictionary<string, PlatformWindowStats> PlatformStatsById { get; }

        public CurrentWindowSummary(
            long total,
            long succeeded,
            long tokens,
            decimal cacheSavings,
            long pricedCount,
            decimal usd,
            long unpricedCount,
            long unreconciledCount,
            int identityCount,
            int callerCount,
            long? p95Ms,
            long[] sparkTotal,
            long[] sparkSucceeded,
            long[] sparkTokens,
            decimal[] sparkUsd,
            long[] sparkUserCounts,
            long?[] sparkP95Ms,
            long[] trafficOk,
            long[] trafficErr,
            List<(string Key, string Label, long Count)> callerGroups,
            List<(string Key, string Label, long Count)> modelGroups,
            List<(string Key, string Label, long Count)> identityGroups,
            List<(string Key, string Label, long Count)> keyGroups,
            Dictionary<string, PlatformWindowStats> platformStatsById)
        {
            Total = total;
            Succeeded = succeeded;
            Tokens = tokens;
            CacheSavings = cacheSavings;
            PricedCount = pricedCount;
            Usd = usd;
            UnpricedCount = unpricedCount;
            UnreconciledCount = unreconciledCount;
            IdentityCount = identityCount;
            CallerCount = callerCount;
            P95Ms = p95Ms;
            _sparkTotal = sparkTotal;
            _sparkSucceeded = sparkSucceeded;
            _sparkTokens = sparkTokens;
            _sparkUsd = sparkUsd;
            _sparkUserCounts = sparkUserCounts;
            _sparkP95Ms = sparkP95Ms;
            _trafficOk = trafficOk;
            _trafficErr = trafficErr;
            _callerGroups = callerGroups;
            _modelGroups = modelGroups;
            _identityGroups = identityGroups;
            _keyGroups = keyGroups;
            PlatformStatsById = platformStatsById;
        }

        public List<OverviewKpiDto> BuildKpis(PrevWindowSummary prev, OverviewRangeSpec spec)
        {
            var reqSeries = _sparkTotal.Select(c => (double)c).ToList();

            var fallbackSuccRate = Total > 0 ? Math.Round(Succeeded * 100.0 / Total, 1) : 100.0;
            var lastSuccRate = fallbackSuccRate;
            var succSeries = new List<double>(_sparkTotal.Length);
            for (var i = 0; i < _sparkTotal.Length; i++)
            {
                if (_sparkTotal[i] > 0)
                    lastSuccRate = Math.Round(_sparkSucceeded[i] * 100.0 / _sparkTotal[i], 1);
                succSeries.Add(lastSuccRate);
            }

            var fallbackP95Sec = P95Ms is not null ? Math.Round(P95Ms.Value / 1000.0, 2) : 0.0;
            var lastP95Sec = fallbackP95Sec;
            var p95Series = new List<double>(_sparkP95Ms.Length);
            for (var i = 0; i < _sparkP95Ms.Length; i++)
            {
                if (_sparkP95Ms[i] is { } bp95)
                    lastP95Sec = Math.Round(bp95 / 1000.0, 2);
                p95Series.Add(lastP95Sec);
            }

            var idSeries = _sparkUserCounts.Select(c => (double)c).ToList();
            var tokSeries = _sparkTokens.Select(t => (double)t).ToList();
            var costSeries = _sparkUsd.Select(c => (double)c).ToList();

            return
            [
                OverviewConsolePolicy.ComputeRequestKpi(Total, prev.Total, spec.PeriodLabel, reqSeries),
                OverviewConsolePolicy.ComputeSuccessRateKpi(Total, Succeeded, prev.Total, prev.Succeeded, spec.PeriodLabel, succSeries),
                OverviewConsolePolicy.ComputeP95Kpi(P95Ms, prev.P95Ms, spec.PeriodLabel, p95Series),
                OverviewConsolePolicy.ComputeIdentityKpi(IdentityCount, CallerCount, prev.IdentityCount, spec.PeriodLabel, idSeries),
                OverviewConsolePolicy.ComputeTokenKpi(Tokens, prev.Tokens, CacheSavings, spec.PeriodLabel, tokSeries),
                OverviewConsolePolicy.ComputeCostKpi(Total, (int)Math.Min(int.MaxValue, PricedCount), Usd, prev.PricedCount, prev.Usd, spec.PeriodLabel, costSeries),
            ];
        }

        public List<OverviewTrafficBucketDto> BuildTrafficBuckets(OverviewRangeSpec spec, DateTime fromUtc, DateTime toUtc)
        {
            var count = _trafficOk.Length;
            var totalTicks = Math.Max(1L, (toUtc - fromUtc).Ticks);
            var result = new List<OverviewTrafficBucketDto>(count);
            for (var i = 0; i < count; i++)
            {
                var bucketStartUtc = fromUtc.AddTicks(totalTicks * i / count);
                var bucketEndUtc = i == count - 1
                    ? toUtc
                    : fromUtc.AddTicks(totalTicks * (i + 1) / count);
                var localStart = bucketStartUtc + ChinaOffset;
                var label = spec.Range == "24h"
                    ? localStart.ToString("HH:mm", CultureInfo.InvariantCulture)
                    : localStart.ToString("MM/dd", CultureInfo.InvariantCulture);
                result.Add(new OverviewTrafficBucketDto(
                    label,
                    _trafficOk[i],
                    _trafficErr[i],
                    ((DateTime?)bucketStartUtc).ToIso() ?? string.Empty,
                    ((DateTime?)bucketEndUtc).ToIso() ?? string.Empty));
            }
            return result;
        }

        public IEnumerable<string> CallerKeys => _callerGroups.Select(g => g.Key);

        public OverviewDistributionDto BuildDistribution(IReadOnlyDictionary<string, string>? callerDisplayNames = null)
        {
            var callerGroups = callerDisplayNames is { Count: > 0 }
                ? _callerGroups.Select(g =>
                    callerDisplayNames.TryGetValue(g.Key, out var disp) && !string.IsNullOrWhiteSpace(disp)
                        ? (g.Key, disp, g.Count)
                        : g)
                : _callerGroups;
            return new(
                Caller: OverviewConsolePolicy.BuildDistribution(callerGroups, "个调用方", topCount: 3),
                Model: OverviewConsolePolicy.BuildDistribution(_modelGroups, "个型号", topCount: 3),
                Identity: OverviewConsolePolicy.BuildDistribution(_identityGroups, "个身份", topCount: 3),
                Key: OverviewConsolePolicy.BuildDistribution(_keyGroups, "把密钥", topCount: 3));
        }
    }

    public static PrevWindowSummary ParsePrevWindowResult(BsonDocument facetDoc)
    {
        var totals = facetDoc.GetValue("totals", new BsonArray()).AsBsonArray.FirstOrDefault()?.AsBsonDocument;
        var identityCountDoc = facetDoc.GetValue("identities", new BsonArray()).AsBsonArray.FirstOrDefault()?.AsBsonDocument;
        var durHistogram = new List<(long DurationBucketMs, long Count)>();
        foreach (var v in facetDoc.GetValue("durations", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var bucket = d.AsNullableLong("_id");
            var count = d.AsNullableLong("n") ?? 0L;
            if (bucket is >= 0 && count > 0) durHistogram.Add((bucket.Value, count));
        }

        return new PrevWindowSummary
        {
            Total = totals?.AsNullableLong("total") ?? 0L,
            Succeeded = totals?.AsNullableLong("succeeded") ?? 0L,
            Tokens = totals?.AsNullableLong("tokens") ?? 0L,
            PricedCount = (int)Math.Min(int.MaxValue, totals?.AsNullableLong("pricedCount") ?? 0L),
            Usd = totals?.AsNullableDecimal("usd") ?? 0m,
            IdentityCount = (int)Math.Min(int.MaxValue, identityCountDoc?.AsNullableLong("n") ?? 0L),
            P95Ms = OverviewConsolePolicy.ComputePercentile95FromHistogram(durHistogram),
        };
    }

    public static CurrentWindowSummary ParseCurrentWindowResult(
        BsonDocument facetDoc,
        OverviewRangeSpec spec,
        DateTime fromUtc,
        DateTime toUtc,
        IReadOnlyDictionary<string, string> keyNamesById)
    {
        _ = fromUtc;
        _ = toUtc;
        var totals = facetDoc.GetValue("totals", new BsonArray()).AsBsonArray.FirstOrDefault()?.AsBsonDocument;
        var total = totals?.AsNullableLong("total") ?? 0L;
        var succeeded = totals?.AsNullableLong("succeeded") ?? 0L;
        var tokens = totals?.AsNullableLong("tokens") ?? 0L;
        var cacheSavings = totals?.AsNullableDecimal("cacheSavings") ?? 0m;
        var pricedCount = totals?.AsNullableLong("pricedCount") ?? 0L;
        var usd = totals?.AsNullableDecimal("usd") ?? 0m;
        var unpricedCount = totals?.AsNullableLong("unpricedCount") ?? 0L;
        var unreconciledCount = totals?.AsNullableLong("unreconciledCount") ?? 0L;

        var sparkTotal = new long[spec.SparkBuckets];
        var sparkSucceeded = new long[spec.SparkBuckets];
        var sparkTokens = new long[spec.SparkBuckets];
        var sparkUsd = new decimal[spec.SparkBuckets];
        foreach (var v in facetDoc.GetValue("spark", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var idx = d.AsNullableInt("_id") ?? 0;
            if (idx < 0 || idx >= spec.SparkBuckets) continue;
            sparkTotal[idx] = d.AsNullableLong("total") ?? 0L;
            sparkSucceeded[idx] = d.AsNullableLong("succeeded") ?? 0L;
            sparkTokens[idx] = d.AsNullableLong("tokens") ?? 0L;
            sparkUsd[idx] = d.AsNullableDecimal("usd") ?? 0m;
        }

        var sparkUserCounts = new long[spec.SparkBuckets];
        foreach (var v in facetDoc.GetValue("sparkUsers", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var idx = d.AsNullableInt("_id") ?? 0;
            if (idx < 0 || idx >= spec.SparkBuckets) continue;
            sparkUserCounts[idx] = d.AsNullableLong("count") ?? 0L;
        }

        var sparkDurMaps = Enumerable.Range(0, spec.SparkBuckets)
            .Select(_ => new List<(long DurationBucketMs, long Count)>())
            .ToArray();
        var globalDurMap = new Dictionary<long, long>();
        foreach (var v in facetDoc.GetValue("sparkDur", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            if (!d.TryGetValue("_id", out var idVal) || !idVal.IsBsonDocument) continue;
            var idDoc = idVal.AsBsonDocument;
            var idx = idDoc.AsNullableInt("b") ?? 0;
            var durBucket = idDoc.AsNullableLong("d");
            var count = d.AsNullableLong("n") ?? 0L;
            if (durBucket is null or < 0 || count <= 0) continue;
            if (idx >= 0 && idx < spec.SparkBuckets)
                sparkDurMaps[idx].Add((durBucket.Value, count));
            globalDurMap[durBucket.Value] = globalDurMap.GetValueOrDefault(durBucket.Value) + count;
        }
        var sparkP95Ms = sparkDurMaps
            .Select(m => OverviewConsolePolicy.ComputePercentile95FromHistogram(m))
            .ToArray();
        var globalP95Ms = OverviewConsolePolicy.ComputePercentile95FromHistogram(
            globalDurMap.Select(kv => (kv.Key, kv.Value)));

        var trafficOk = new long[spec.TrafficBuckets];
        var trafficErr = new long[spec.TrafficBuckets];
        foreach (var v in facetDoc.GetValue("traffic", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var idx = d.AsNullableInt("_id") ?? 0;
            if (idx < 0 || idx >= spec.TrafficBuckets) continue;
            trafficOk[idx] = d.AsNullableLong("ok") ?? 0L;
            trafficErr[idx] = d.AsNullableLong("err") ?? 0L;
        }

        var callerGroups = new List<(string Key, string Label, long Count)>();
        foreach (var v in facetDoc.GetValue("callers", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var key = d.GetStringOrEmpty("_id");
            var label = d.AsNullableString("label")?.Trim();
            var count = d.AsNullableLong("count") ?? 0L;
            if (!string.IsNullOrWhiteSpace(key) && count > 0)
                callerGroups.Add((key, !string.IsNullOrWhiteSpace(label) ? label : key, count));
        }

        var modelGroups = new List<(string Key, string Label, long Count)>();
        foreach (var v in facetDoc.GetValue("models", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var key = d.GetStringOrEmpty("_id");
            var label = d.AsNullableString("label")?.Trim();
            var count = d.AsNullableLong("count") ?? 0L;
            if (!string.IsNullOrWhiteSpace(key) && count > 0)
                modelGroups.Add((key, !string.IsNullOrWhiteSpace(label) ? label : key, count));
        }

        var identityCount = 0;
        var identityGroups = new List<(string Key, string Label, long Count)>();
        foreach (var v in facetDoc.GetValue("identities", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var rawUserKey = d.GetStringOrEmpty("_id");
            var count = d.AsNullableLong("count") ?? 0L;
            if (string.IsNullOrWhiteSpace(rawUserKey) || count <= 0) continue;
            identityCount++;
            var maskedId = OverviewConsolePolicy.MaskIdentity(rawUserKey);
            if (!string.IsNullOrWhiteSpace(maskedId))
                identityGroups.Add((maskedId, maskedId, count));
        }

        var keyMerged = new Dictionary<string, (string Label, long Count)>(StringComparer.OrdinalIgnoreCase);
        foreach (var v in facetDoc.GetValue("keys", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            if (!d.TryGetValue("_id", out var idVal) || !idVal.IsBsonDocument) continue;
            var idDoc = idVal.AsBsonDocument;
            var count = d.AsNullableLong("count") ?? 0L;
            if (count <= 0) continue;
            var bucket = ResolveKeyBucketLabel(
                idDoc.AsNullableString("id"),
                idDoc.AsNullableString("pfx"),
                keyNamesById);
            if (keyMerged.TryGetValue(bucket.Key, out var existing))
                keyMerged[bucket.Key] = (existing.Label, existing.Count + count);
            else
                keyMerged[bucket.Key] = (bucket.Label, count);
        }
        var keyGroups = keyMerged.Select(kv => (kv.Key, kv.Value.Label, kv.Value.Count)).ToList();

        var platformStatsById = new Dictionary<string, PlatformWindowStats>(StringComparer.Ordinal);
        foreach (var v in facetDoc.GetValue("platforms", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            var pKey = d.GetStringOrEmpty("_id");
            platformStatsById[pKey] = new PlatformWindowStats
            {
                TotalCalls = d.AsNullableLong("totalCalls") ?? 0L,
                FailedCalls = d.AsNullableLong("failedCalls") ?? 0L,
                RateLimitedCalls = d.AsNullableLong("rateLimitedCalls") ?? 0L,
                LatestFailedAt = d.AsNullableUtcDateTime("latestFailedAt"),
            };
        }
        foreach (var v in facetDoc.GetValue("platformFailedCallers", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            if (!d.TryGetValue("_id", out var idVal) || !idVal.IsBsonDocument) continue;
            var idDoc = idVal.AsBsonDocument;
            var pKey = idDoc.GetStringOrEmpty("p");
            var label = d.AsNullableString("label")?.Trim() ?? idDoc.GetStringOrEmpty("c");
            var count = d.AsNullableLong("count") ?? 0L;
            if (!string.IsNullOrWhiteSpace(label) && count > 0 && platformStatsById.TryGetValue(pKey, out var stats))
                stats.FailedCallerCounts[label] = stats.FailedCallerCounts.GetValueOrDefault(label) + count;
        }
        foreach (var v in facetDoc.GetValue("platformRateLimitedNames", new BsonArray()).AsBsonArray)
        {
            if (!v.IsBsonDocument) continue;
            var d = v.AsBsonDocument;
            if (!d.TryGetValue("_id", out var idVal) || !idVal.IsBsonDocument) continue;
            var idDoc = idVal.AsBsonDocument;
            var pKey = idDoc.GetStringOrEmpty("p");
            var name = idDoc.GetStringOrEmpty("n");
            var count = d.AsNullableLong("count") ?? 0L;
            if (!string.IsNullOrWhiteSpace(name) && count > 0 && platformStatsById.TryGetValue(pKey, out var stats))
                stats.RateLimitedPlatformNames[name] = stats.RateLimitedPlatformNames.GetValueOrDefault(name) + count;
        }

        return new CurrentWindowSummary(
            total, succeeded, tokens, cacheSavings, pricedCount, usd, unpricedCount, unreconciledCount,
            identityCount, callerGroups.Count, globalP95Ms,
            sparkTotal, sparkSucceeded, sparkTokens, sparkUsd, sparkUserCounts, sparkP95Ms,
            trafficOk, trafficErr,
            callerGroups, modelGroups, identityGroups, keyGroups,
            platformStatsById);
    }

    private static (string Key, string Label) ResolveKeyBucketLabel(
        string? serviceKeyId,
        string? serviceKeyPrefix,
        IReadOnlyDictionary<string, string> keyNamesById)
    {
        if (!string.IsNullOrWhiteSpace(serviceKeyId))
        {
            if (keyNamesById.TryGetValue(serviceKeyId, out var name) && !string.IsNullOrWhiteSpace(name))
                return (serviceKeyId, name);
            var fallback = !string.IsNullOrWhiteSpace(serviceKeyPrefix) ? serviceKeyPrefix : "受管接入密钥";
            return (serviceKeyId, fallback);
        }

        if (!string.IsNullOrWhiteSpace(serviceKeyPrefix))
            return ($"pfx:{serviceKeyPrefix}", serviceKeyPrefix);

        return ("internal-or-untagged", "内部直连身份");
    }

    public static (
        List<OverviewUpstreamHealthDto> Upstreams,
        int TotalUnhealthyCount,
        List<OverviewTodoCandidate> Todos,
        HashSet<string> AlertedPlatformIds)
        EvaluateProvidersAndTodos(
            IReadOnlyList<BsonDocument> platformDocs,
            IReadOnlyDictionary<string, PlatformWindowStats> platformStatsById,
            IConfiguration config,
            DateTime nowUtc,
            IReadOnlyDictionary<string, string>? callerDisplayNames = null)
    {
        var todos = new List<OverviewTodoCandidate>();
        var alertedIds = new HashSet<string>(StringComparer.Ordinal);
        var upstreamsWithCalls = new List<(OverviewUpstreamHealthDto Dto, long Calls)>();

        foreach (var doc in platformDocs)
        {
            var id = doc.GetStringOrEmpty("_id");
            var name = doc.AsNullableString("Name")?.Trim();
            if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(name)) continue;
            if ((doc.AsNullableBool("Enabled") ?? true) == false) continue;
            if (IsDevStubName(name)) continue;

            var encrypted = doc.AsNullableString("ApiKeyEncrypted");
            var decryptState = "missing";
            if (!string.IsNullOrWhiteSpace(encrypted))
            {
                var decrypt = GwApiKeyCrypto.Decrypt(encrypted, config);
                decryptState = decrypt.Success ? "ok" : "unreadable";
            }

            var (verifyState, verifyText, verifyHttpStatus, verifyAt, consecutiveFailures) = ReadKeyVerification(doc);
            platformStatsById.TryGetValue(id, out var pStats);
            var totalCalls = pStats?.TotalCalls ?? 0L;
            var failedCalls = pStats?.FailedCalls ?? 0L;

            var isUnreadable = decryptState == "unreadable"
                || string.Equals(verifyState, "unreadable", StringComparison.OrdinalIgnoreCase);
            var isVerifyErr = string.Equals(verifyState, "err", StringComparison.OrdinalIgnoreCase);
            var isMissing = decryptState == "missing"
                || string.Equals(verifyState, "missing", StringComparison.OrdinalIgnoreCase);
            var allRecentCallsFailed = totalCalls >= 3 && failedCalls == totalCalls;

            var upstreamOk = !isUnreadable && !isVerifyErr && !isMissing && !allRecentCallsFailed;
            upstreamsWithCalls.Add((new OverviewUpstreamHealthDto(id, name, upstreamOk), totalCalls));

            if (isUnreadable)
            {
                alertedIds.Add(id);
                var updatedAt = verifyAt ?? doc.AsNullableUtcDateTime("UpdatedAt");
                todos.Add(new OverviewTodoCandidate(
                    Tone: "err",
                    CategoryOrder: 1,
                    ImpactScore: Math.Max(100, totalCalls),
                    Title: $"{name} 密钥无法解密",
                    Desc: !string.IsNullOrWhiteSpace(verifyText) ? verifyText : "服务端无法解密已保存的密钥，请重新录入",
                    When: OverviewConsolePolicy.FormatRelativeWhen(updatedAt, nowUtc),
                    To: $"/platforms?open=replace-{Uri.EscapeDataString(id)}"));
            }
            else if (isVerifyErr)
            {
                alertedIds.Add(id);
                var title = verifyHttpStatus is 401 or 403 ? $"{name} 拒绝请求" : $"{name} 密钥验证异常";
                var descParts = new List<string>();
                if (!string.IsNullOrWhiteSpace(verifyText))
                    descParts.Add(verifyText);
                else if (verifyHttpStatus is not null)
                    descParts.Add($"HTTP {verifyHttpStatus}");
                if (consecutiveFailures is > 1)
                    descParts.Add($"连续 {consecutiveFailures} 次失败");
                var topCaller = pStats?.FailedCallerCounts
                    .OrderByDescending(kv => kv.Value)
                    .Select(kv => kv.Key)
                    .FirstOrDefault();
                if (!string.IsNullOrWhiteSpace(topCaller))
                {
                    var topCallerLabel = callerDisplayNames is not null && callerDisplayNames.TryGetValue(topCaller, out var disp)
                        ? disp : topCaller;
                    descParts.Add($"影响 {topCallerLabel}");
                }

                todos.Add(new OverviewTodoCandidate(
                    Tone: "err",
                    CategoryOrder: 1,
                    ImpactScore: Math.Max(consecutiveFailures ?? 1, failedCalls + 50),
                    Title: title,
                    Desc: descParts.Count > 0 ? string.Join("，", descParts) : "最近鉴权验证未通过，请检查并替换密钥",
                    When: OverviewConsolePolicy.FormatRelativeWhen(verifyAt, nowUtc),
                    To: $"/platforms?open=replace-{Uri.EscapeDataString(id)}"));
            }
        }

        // 在 Take(8) 截断展示列表前先统计真实异常上游总数
        var totalUnhealthyCount = upstreamsWithCalls.Count(x => !x.Dto.Ok);

        var orderedUpstreams = upstreamsWithCalls
            .OrderBy(x => x.Dto.Ok ? 1 : 0)
            .ThenByDescending(x => x.Calls)
            .ThenBy(x => x.Dto.Name, StringComparer.OrdinalIgnoreCase)
            .Take(8)
            .Select(x => x.Dto)
            .ToList();

        return (orderedUpstreams, totalUnhealthyCount, todos, alertedIds);
    }

    private static (string? State, string? Text, int? HttpStatus, DateTime? At, long? ConsecutiveFailures)
        ReadKeyVerification(BsonDocument platformDoc)
    {
        BsonDocument? sub = null;
        if (platformDoc.TryGetValue("KeyVerification", out var kv) && kv.IsBsonDocument)
            sub = kv.AsBsonDocument;
        else if (platformDoc.TryGetValue("keyVerification", out var kvLower) && kvLower.IsBsonDocument)
            sub = kvLower.AsBsonDocument;

        if (sub is null) return (null, null, null, null, null);

        var state = (sub.AsNullableString("State") ?? sub.AsNullableString("state"))?.Trim();
        var text = (sub.AsNullableString("Text") ?? sub.AsNullableString("text"))?.Trim();
        var httpStatus = sub.AsNullableInt("HttpStatus") ?? sub.AsNullableInt("httpStatus");
        var at = sub.AsNullableUtcDateTime("At") ?? sub.AsNullableUtcDateTime("at");
        var consecutive = sub.AsNullableLong("ConsecutiveFailures") ?? sub.AsNullableLong("consecutiveFailures");
        return (state, text, httpStatus, at, consecutive);
    }

    private static OverviewTodoCandidate? EvaluateFailureOrRateLimitTodo(
        long totalWindowCalls,
        IReadOnlyDictionary<string, PlatformWindowStats> platformStatsById,
        IReadOnlySet<string> alertedPlatformIds,
        DateTime nowUtc,
        IReadOnlyDictionary<string, string>? callerDisplayNames = null)
    {
        if (totalWindowCalls <= 0) return null;

        long failedCount = 0;
        long rateLimitedCount = 0;
        DateTime? latestFailedAt = null;
        var callerCounts = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        var rateLimitedPlatforms = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);

        foreach (var (platformId, stats) in platformStatsById)
        {
            if (platformId.Length > 0 && alertedPlatformIds.Contains(platformId))
                continue;
            failedCount += stats.FailedCalls;
            rateLimitedCount += stats.RateLimitedCalls;
            if (stats.LatestFailedAt is not null && (latestFailedAt is null || stats.LatestFailedAt > latestFailedAt))
                latestFailedAt = stats.LatestFailedAt;
            foreach (var (caller, cnt) in stats.FailedCallerCounts)
                callerCounts[caller] = callerCounts.GetValueOrDefault(caller) + cnt;
            foreach (var (pName, cnt) in stats.RateLimitedPlatformNames)
                rateLimitedPlatforms[pName] = rateLimitedPlatforms.GetValueOrDefault(pName) + cnt;
        }

        if (failedCount == 0) return null;

        var topCaller = callerCounts
            .OrderByDescending(kv => kv.Value)
            .Select(kv => kv.Key)
            .FirstOrDefault();
        var topCallerLabel = !string.IsNullOrWhiteSpace(topCaller)
            && callerDisplayNames is not null
            && callerDisplayNames.TryGetValue(topCaller, out var mappedTopCaller)
            ? mappedTopCaller
            : topCaller;

        if (rateLimitedCount >= 3)
        {
            var topPlatform = rateLimitedPlatforms
                .OrderByDescending(kv => kv.Value)
                .Select(kv => kv.Key)
                .FirstOrDefault();
            var title = !string.IsNullOrWhiteSpace(topPlatform)
                ? $"{topPlatform} 近期触发限流"
                : "上游近期触发限流";
            var desc = !string.IsNullOrWhiteSpace(topCallerLabel)
                ? $"{rateLimitedCount} 次 429 限流，影响 {topCallerLabel}"
                : $"共观测到 {rateLimitedCount} 次 429 限流请求";

            return new OverviewTodoCandidate(
                Tone: rateLimitedCount >= 20 ? "err" : "warn",
                CategoryOrder: 2,
                ImpactScore: rateLimitedCount,
                Title: title,
                Desc: desc,
                When: OverviewConsolePolicy.FormatRelativeWhen(latestFailedAt, nowUtc),
                To: "/logs?status=failed");
        }

        var failRate = failedCount * 100.0 / totalWindowCalls;
        if (failedCount >= 5 || (failedCount >= 3 && failRate >= 5.0))
        {
            var tone = failRate >= 10.0 || failedCount >= 20 ? "err" : "warn";
            var desc = !string.IsNullOrWhiteSpace(topCallerLabel)
                ? $"{failedCount} 次调用失败，影响 {topCallerLabel}"
                : $"当前范围共 {failedCount} 次请求调用失败";

            return new OverviewTodoCandidate(
                Tone: tone,
                CategoryOrder: 2,
                ImpactScore: failedCount,
                Title: "近期调用失败激增",
                Desc: desc,
                When: OverviewConsolePolicy.FormatRelativeWhen(latestFailedAt, nowUtc),
                To: "/logs?status=failed");
        }

        return null;
    }

    private static bool IsDevStubName(string? name)
        => !string.IsNullOrWhiteSpace(name)
           && (name.Contains("开发桩", StringComparison.Ordinal)
               || Regex.IsMatch(name, @"(^|[^a-z])stub([^a-z]|$)", RegexOptions.IgnoreCase));

    private static string FormatVersion(string? gitCommit)
    {
        if (string.IsNullOrWhiteSpace(gitCommit)) return "dev";
        var trimmed = gitCommit.Trim();
        if (trimmed.StartsWith("sha-", StringComparison.OrdinalIgnoreCase))
            trimmed = trimmed[4..];
        return trimmed.Length > 12 ? trimmed[..7] : trimmed;
    }
}
