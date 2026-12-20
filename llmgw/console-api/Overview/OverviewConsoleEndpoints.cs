using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Logs;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Provisioning;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.Overview;

public static class OverviewConsoleEndpoints
{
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
        var mapPlatforms = mapDatabase.GetCollection<BsonDocument>("llmplatforms");
        var mapModels = mapDatabase.GetCollection<BsonDocument>("llmmodels");

        app.MapGet("/gw/overview/console", async (HttpContext http, string? range) =>
        {
            if (!OverviewConsolePolicy.TryParseRange(range, out var spec))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_RANGE", "range 仅支持 24h、7d 或 30d"),
                    jsonOptions,
                    statusCode: 400);
            }

            var ct = http.RequestAborted;
            var access = TenantAccess.GetRequired(http);
            var isInternalTenant = string.Equals(access.TenantId, internalTenantId, StringComparison.Ordinal);
            var canReadRecentRequests = TenantAccess.HasPermission(http.User, LlmGwPermissions.LogsRead);

            var pingSw = Stopwatch.StartNew();
            await gatewayDatabase.RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1), cancellationToken: ct);
            pingSw.Stop();
            var latencyMs = Math.Max(1L, pingSw.ElapsedMilliseconds);

            var nowUtc = DateTime.UtcNow;
            var currentFromUtc = nowUtc - spec.Duration;
            var prevFromUtc = currentFromUtc - spec.Duration;

            var currentFilter = TenantAccess.FilterTeamScope(http, BuildOverviewBusinessLogFilter(currentFromUtc, nowUtc));
            var prevFilter = TenantAccess.FilterTeamScope(http, BuildOverviewBusinessLogFilter(prevFromUtc, currentFromUtc));

            var currentProjection = Builders<BsonDocument>.Projection
                .Include("StartedAt")
                .Include("Status")
                .Include("StatusCode")
                .Include("DurationMs")
                .Include("InputTokens")
                .Include("OutputTokens")
                .Include("InputPricePerMillion")
                .Include("OutputPricePerMillion")
                .Include("CacheReadInputTokens")
                .Include("EstimatedCacheReadCost")
                .Include("CostStatus")
                .Include("EstimatedCost")
                .Include("EstimatedCostCurrency")
                .Include("EstimatedCostUsd")
                .Include("ReconciliationStatus")
                .Include("UserId")
                .Include("AppCallerCode")
                .Include("AppCallerCodeDisplayName")
                .Include("AppCallerTitle")
                .Include("Model")
                .Include("LogicalModelPublicId")
                .Include("PlatformId")
                .Include("PlatformName")
                .Include("Provider")
                .Include("ServiceKeyId")
                .Include("ServiceKeyPrefix")
                .Include("IsHealthProbe")
                .Include("RequestPurpose");

            var prevProjection = Builders<BsonDocument>.Projection
                .Include("Status")
                .Include("DurationMs")
                .Include("InputTokens")
                .Include("OutputTokens")
                .Include("InputPricePerMillion")
                .Include("OutputPricePerMillion")
                .Include("CostStatus")
                .Include("EstimatedCost")
                .Include("EstimatedCostCurrency")
                .Include("EstimatedCostUsd")
                .Include("UserId")
                .Include("IsHealthProbe")
                .Include("RequestPurpose");

            var currentRawDocs = await logs.Find(currentFilter).Project(currentProjection).ToListAsync(ct);
            var prevRawDocs = await logs.Find(prevFilter).Project(prevProjection).ToListAsync(ct);

            var currentDocs = currentRawDocs
                .Where(d => !OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                    d.AsNullableBool("IsHealthProbe"),
                    d.AsNullableString("RequestPurpose")))
                .ToList();
            var prevDocs = prevRawDocs
                .Where(d => !OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                    d.AsNullableBool("IsHealthProbe"),
                    d.AsNullableString("RequestPurpose")))
                .ToList();

            var keyProjection = Builders<BsonDocument>.Projection
                .Include("Name")
                .Include("KeyPrefix");
            var keyDocs = await serviceKeys.Find(TenantAccess.FilterTeamScope(http, Builders<BsonDocument>.Filter.Empty))
                .Project(keyProjection)
                .ToListAsync(ct);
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

            // 供应方与模型（内部租户合并 MAP 遗留集合，去重 _id，与 /gw/platforms 及 /gw/models 一致）
            var gwPlatformDocs = await gwPlatforms.Find(TenantAccess.Filter(http)).ToListAsync(ct);
            var mapPlatformDocs = isInternalTenant
                ? await mapPlatforms.Find(FilterDefinition<BsonDocument>.Empty).ToListAsync(ct)
                : [];
            var gwPlatformIds = gwPlatformDocs
                .Select(d => d.GetStringOrEmpty("_id"))
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .ToHashSet(StringComparer.Ordinal);
            var allPlatformDocs = gwPlatformDocs
                .Concat(mapPlatformDocs.Where(d => !gwPlatformIds.Contains(d.GetStringOrEmpty("_id"))))
                .ToList();

            var gwModelDocs = await gwModels.Find(TenantAccess.Filter(http)).ToListAsync(ct);
            var mapModelDocs = isInternalTenant
                ? await mapModels.Find(FilterDefinition<BsonDocument>.Empty).ToListAsync(ct)
                : [];
            var gwModelIds = gwModelDocs
                .Select(d => d.GetStringOrEmpty("_id"))
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .ToHashSet(StringComparer.Ordinal);
            var allModelDocs = gwModelDocs
                .Concat(mapModelDocs.Where(d => !gwModelIds.Contains(d.GetStringOrEmpty("_id"))))
                .ToList();

            // ── 1. 解析每笔日志的归一化指标 ──
            var parsedCurrent = currentDocs.Select(ParseLogSample).ToList();
            var parsedPrev = prevDocs.Select(ParseLogSample).ToList();

            // ── 2. 六项 KPI 与小走势（12–16 点）──
            var kpis = BuildKpis(parsedCurrent, parsedPrev, spec, currentFromUtc, nowUtc);

            // ── 3. 请求量成败分桶柱图 ──
            var traffic = BuildTrafficBuckets(parsedCurrent, spec, currentFromUtc, nowUtc);
            var axisLabels = OverviewConsolePolicy.BuildAxisLabels(spec.Range, currentFromUtc, nowUtc);

            // ── 4. 最近请求（最多 20 条，仅 LogsRead 可见）──
            var recent = new List<OverviewRecentDto>();
            if (canReadRecentRequests)
            {
                var recentProjection = Builders<BsonDocument>.Projection
                    .Include("RequestId")
                    .Include("StartedAt")
                    .Include("Status")
                    .Include("StatusCode")
                    .Include("DurationMs")
                    .Include("InputTokens")
                    .Include("OutputTokens")
                    .Include("InputPricePerMillion")
                    .Include("OutputPricePerMillion")
                    .Include("CostStatus")
                    .Include("EstimatedCost")
                    .Include("EstimatedCostCurrency")
                    .Include("EstimatedCostUsd")
                    .Include("AppCallerCode")
                    .Include("AppCallerCodeDisplayName")
                    .Include("AppCallerTitle")
                    .Include("ClientCode")
                    .Include("SourceSystem")
                    .Include("Model")
                    .Include("LogicalModelPublicId")
                    .Include("IsFallback")
                    .Include("IsHealthProbe")
                    .Include("RequestPurpose");

                var recentDocs = await logs.Find(currentFilter)
                    .Sort(Builders<BsonDocument>.Sort.Descending("StartedAt"))
                    .Project(recentProjection)
                    .Limit(20)
                    .ToListAsync(ct);
                recentDocs = recentDocs
                    .Where(d => !OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                        d.AsNullableBool("IsHealthProbe"),
                        d.AsNullableString("RequestPurpose")))
                    .ToList();

                await LogAppCallerNames.FillMissingAsync(http, recentDocs, gatewayDatabase, mapDatabase, internalTenantId);

                foreach (var doc in recentDocs)
                {
                    var sample = ParseLogSample(doc);
                    var startedAt = doc.AsNullableUtcDateTime("StartedAt");
                    var caller = doc.AsNullableString("AppCallerCode")?.Trim();
                    if (string.IsNullOrWhiteSpace(caller))
                    {
                        caller = doc.AsNullableString("ClientCode")?.Trim()
                            ?? doc.AsNullableString("SourceSystem")?.Trim()
                            ?? "未声明调用方";
                    }

                    var model = doc.AsNullableString("Model")?.Trim();
                    if (string.IsNullOrWhiteSpace(model))
                    {
                        model = doc.AsNullableString("LogicalModelPublicId")?.Trim() ?? "未知型号";
                    }

                    var ok = string.Equals(sample.Status, "succeeded", StringComparison.OrdinalIgnoreCase);
                    recent.Add(new OverviewRecentDto(
                        Id: doc.GetStringOrEmpty("_id"),
                        RequestId: doc.GetStringOrEmpty("RequestId"),
                        StartedAt: startedAt.ToIso() ?? string.Empty,
                        Time: OverviewConsolePolicy.FormatRecentTime(startedAt, spec.Range),
                        Caller: caller!,
                        Model: model!,
                        Ok: ok,
                        Result: OverviewConsolePolicy.FormatResultPhrase(
                            sample.Status,
                            doc.AsNullableInt("StatusCode"),
                            doc.AsNullableBool("IsFallback") == true),
                        Ms: OverviewConsolePolicy.FormatDurationMs(sample.DurationMs),
                        Cost: OverviewConsolePolicy.FormatRecentCost(ok, sample.CostStatus, sample.UsdAmount)));
                }
            }

            // ── 5. 调用分布四维（caller / model / identity / key）──
            var callerGroups = parsedCurrent
                .Where(x => !string.IsNullOrWhiteSpace(x.CallerCode))
                .GroupBy(x => x.CallerCode!, StringComparer.OrdinalIgnoreCase)
                .Select(g => (Key: g.Key, Label: g.Key, Count: g.LongCount()));

            var modelGroups = parsedCurrent
                .Where(x => !string.IsNullOrWhiteSpace(x.ModelName))
                .GroupBy(x => x.ModelName!, StringComparer.OrdinalIgnoreCase)
                .Select(g => (Key: g.Key, Label: g.Key, Count: g.LongCount()));

            var identityGroups = parsedCurrent
                .Select(x => OverviewConsolePolicy.MaskIdentity(x.RawUserId))
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .GroupBy(x => x!, StringComparer.Ordinal)
                .Select(g => (Key: g.Key, Label: g.Key, Count: g.LongCount()));

            var keyGroups = parsedCurrent
                .Select(x => ResolveKeyBucketLabel(x.ServiceKeyId, x.ServiceKeyPrefix, keyNamesById))
                .Where(x => !string.IsNullOrWhiteSpace(x.Key))
                .GroupBy(x => x.Key, StringComparer.OrdinalIgnoreCase)
                .Select(g => (Key: g.Key, Label: g.First().Label, Count: g.LongCount()));

            var distribution = new OverviewDistributionDto(
                Caller: OverviewConsolePolicy.BuildDistribution(callerGroups, "个调用方", topCount: 3),
                Model: OverviewConsolePolicy.BuildDistribution(modelGroups, "个型号", topCount: 3),
                Identity: OverviewConsolePolicy.BuildDistribution(identityGroups, "个身份", topCount: 3),
                Key: OverviewConsolePolicy.BuildDistribution(keyGroups, "把密钥", topCount: 3));

            // ── 6. 费用可信度（priced / unpriced / unreconciled）──
            var pricedCount = parsedCurrent.LongCount(x => x.CostStatus == OverviewConsolePolicy.CostStatusPriced);
            var unpricedCount = parsedCurrent.LongCount(x =>
                x.CostStatus is OverviewConsolePolicy.CostStatusUnpriced or OverviewConsolePolicy.CostStatusStaleCurrency);
            // 复用 /gw/cost-reconciliations 的未对账口径：当前窗口业务请求中缺少 ReconciliationStatus 或未标记为 reconciled 的记录数
            var unreconciledCount = parsedCurrent.LongCount(x =>
                !string.Equals(x.ReconciliationStatus, "reconciled", StringComparison.OrdinalIgnoreCase));

            var trust = new OverviewTrustDto(
                Priced: pricedCount,
                Unpriced: unpricedCount,
                Unreconciled: unreconciledCount);

            // ── 7. 供应方健康与需要处理（todos 最多 3 条）──
            var (upstreams, providerTodos, alertedPlatformIds) = EvaluateProvidersAndTodos(
                allPlatformDocs,
                parsedCurrent,
                config,
                nowUtc);

            var todoCandidates = new List<OverviewTodoCandidate>(providerTodos);

            // 待办 (2)：上游近期限流或调用失败激增
            var failureTodo = EvaluateFailureOrRateLimitTodo(parsedCurrent, alertedPlatformIds, nowUtc);
            if (failureTodo is not null)
                todoCandidates.Add(failureTodo);

            // 待办 (3)：启用型号未定价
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
                if (parsedCurrent.Count > 0 && unpricedCount > 0)
                {
                    var unpricedPct = Math.Clamp(
                        (int)Math.Round(unpricedCount * 100m / parsedCurrent.Count, MidpointRounding.AwayFromZero),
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
                    ImpactScore: Math.Max(enabledUnpricedModels, unpricedCount),
                    Title: $"{enabledUnpricedModels} 个启用型号未定价",
                    Desc: unpricedDesc,
                    When: "持续",
                    To: "/models?status=unpriced"));
            }

            // 待办 (4)：旧共享密钥仍在使用或待收口（复用 legacyKeyCutovers / legacyKeyUsage）
            if (isInternalTenant)
            {
                var cutoverPolicy = await legacyKeyCutovers.Find(TenantAccess.Filter(http)).FirstOrDefaultAsync(ct);
                var cutoverStatus = cutoverPolicy?.AsNullableString("Status")?.Trim().ToLowerInvariant() ?? "observing";
                if (cutoverStatus != "revoked")
                {
                    var usageDocs = await legacyKeyUsage.Find(TenantAccess.Filter(http))
                        .Sort(Builders<BsonDocument>.Sort.Descending("LastSeenAt"))
                        .Limit(100)
                        .ToListAsync(ct);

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

            var todos = OverviewConsolePolicy.SelectTopTodos(todoCandidates, maxItems: 3);

            var unhealthyUpstreamCount = upstreams.Count(u => !u.Ok);
            var gatewayOk = unhealthyUpstreamCount == 0;
            var statusText = gatewayOk ? "网关运行正常" : $"{unhealthyUpstreamCount} 个上游需处理";
            var versionText = FormatVersion(gitCommit);

            var health = new OverviewHealthDto(
                StatusText: statusText,
                Ok: gatewayOk,
                LatencyMs: latencyMs,
                Version: versionText,
                Upstreams: upstreams);

            var response = new OverviewConsoleResponseDto(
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
                Health: health);

            return Results.Json(ApiEnvelope<OverviewConsoleResponseDto>.Ok(response), jsonOptions);
        }).RequireAuthorization("UsageRead");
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

    private sealed record LogSample(
        DateTime? StartedAtUtc,
        string Status,
        int? StatusCode,
        long? DurationMs,
        long TotalTokens,
        string CostStatus,
        decimal? UsdAmount,
        decimal CacheSavingsUsd,
        string? ReconciliationStatus,
        string? RawUserId,
        string? CallerCode,
        string? ModelName,
        string? PlatformId,
        string? PlatformName,
        string? ServiceKeyId,
        string? ServiceKeyPrefix);

    private static LogSample ParseLogSample(BsonDocument d)
    {
        var inputTokens = d.AsNullableInt("InputTokens") ?? 0;
        var outputTokens = d.AsNullableInt("OutputTokens") ?? 0;
        var inputPrice = d.AsNullableDecimal("InputPricePerMillion");
        var outputPrice = d.AsNullableDecimal("OutputPricePerMillion");
        var estimatedCost = d.AsNullableDecimal("EstimatedCost");
        var estimatedCurrency = d.AsNullableString("EstimatedCostCurrency");
        var costStatus = OverviewConsolePolicy.ClassifyLogCostStatus(
            d.AsNullableString("CostStatus"),
            inputTokens,
            outputTokens,
            inputPrice,
            outputPrice,
            estimatedCost,
            estimatedCurrency);

        decimal? usd = null;
        if (costStatus == OverviewConsolePolicy.CostStatusPriced)
        {
            usd = d.AsNullableDecimal("EstimatedCostUsd");
            if (usd is null && string.Equals(estimatedCurrency?.Trim(), OverviewConsolePolicy.BillingCurrency, StringComparison.OrdinalIgnoreCase))
            {
                usd = estimatedCost;
            }
        }

        var cacheSavings = 0m;
        var cacheReadTokens = d.AsNullableInt("CacheReadInputTokens") ?? 0;
        var cacheReadCost = d.AsNullableDecimal("EstimatedCacheReadCost");
        if (costStatus == OverviewConsolePolicy.CostStatusPriced
            && cacheReadTokens > 0
            && cacheReadCost is not null
            && inputPrice is not null)
        {
            cacheSavings = Math.Max(0m, cacheReadTokens * inputPrice.Value / 1_000_000m - cacheReadCost.Value);
        }

        var modelName = d.AsNullableString("Model")?.Trim();
        if (string.IsNullOrWhiteSpace(modelName))
            modelName = d.AsNullableString("LogicalModelPublicId")?.Trim();

        return new LogSample(
            StartedAtUtc: d.AsNullableUtcDateTime("StartedAt"),
            Status: d.GetStringOrEmpty("Status").Trim().ToLowerInvariant(),
            StatusCode: d.AsNullableInt("StatusCode"),
            DurationMs: d.AsNullableLong("DurationMs"),
            TotalTokens: (long)Math.Max(0, inputTokens) + Math.Max(0, outputTokens),
            CostStatus: costStatus,
            UsdAmount: usd,
            CacheSavingsUsd: cacheSavings,
            ReconciliationStatus: d.AsNullableString("ReconciliationStatus")?.Trim(),
            RawUserId: d.AsNullableString("UserId")?.Trim(),
            CallerCode: d.AsNullableString("AppCallerCode")?.Trim(),
            ModelName: modelName,
            PlatformId: d.AsNullableString("PlatformId")?.Trim(),
            PlatformName: (d.AsNullableString("PlatformName") ?? d.AsNullableString("Provider"))?.Trim(),
            ServiceKeyId: d.AsNullableString("ServiceKeyId")?.Trim(),
            ServiceKeyPrefix: d.AsNullableString("ServiceKeyPrefix")?.Trim());
    }

    private static List<OverviewKpiDto> BuildKpis(
        IReadOnlyList<LogSample> current,
        IReadOnlyList<LogSample> previous,
        OverviewRangeSpec spec,
        DateTime fromUtc,
        DateTime toUtc)
    {
        var bucketCount = spec.SparkBuckets;
        var totalTicks = Math.Max(1L, (toUtc - fromUtc).Ticks);

        var buckets = Enumerable.Range(0, bucketCount).Select(_ => new List<LogSample>()).ToArray();
        foreach (var item in current)
        {
            var idx = ResolveBucketIndex(item.StartedAtUtc, fromUtc, totalTicks, bucketCount);
            buckets[idx].Add(item);
        }

        var curTotal = current.LongCount();
        var prevTotal = previous.LongCount();
        var curSucceeded = current.LongCount(x => x.Status == "succeeded");
        var prevSucceeded = previous.LongCount(x => x.Status == "succeeded");

        var curDurations = current.Where(x => x.DurationMs is >= 0).Select(x => x.DurationMs!.Value).OrderBy(x => x).ToList();
        var prevDurations = previous.Where(x => x.DurationMs is >= 0).Select(x => x.DurationMs!.Value).OrderBy(x => x).ToList();
        var curP95 = OverviewConsolePolicy.Percentile95(curDurations);
        var prevP95 = OverviewConsolePolicy.Percentile95(prevDurations);

        var curIdentities = current
            .Where(x => !string.IsNullOrWhiteSpace(x.RawUserId))
            .Select(x => x.RawUserId!)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Count();
        var prevIdentities = previous
            .Where(x => !string.IsNullOrWhiteSpace(x.RawUserId))
            .Select(x => x.RawUserId!)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Count();
        var curCallers = current
            .Where(x => !string.IsNullOrWhiteSpace(x.CallerCode))
            .Select(x => x.CallerCode!)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Count();

        var curTokens = current.Sum(x => x.TotalTokens);
        var prevTokens = previous.Sum(x => x.TotalTokens);
        var cacheSavings = current.Sum(x => x.CacheSavingsUsd);

        var curPriced = current.Where(x => x.CostStatus == OverviewConsolePolicy.CostStatusPriced && x.UsdAmount is not null).ToList();
        var prevPriced = previous.Where(x => x.CostStatus == OverviewConsolePolicy.CostStatusPriced && x.UsdAmount is not null).ToList();
        var curUsd = curPriced.Sum(x => x.UsdAmount!.Value);
        var prevUsd = prevPriced.Sum(x => x.UsdAmount!.Value);

        var reqSeries = buckets.Select(b => (double)b.Count).ToList();

        var fallbackSuccRate = curTotal > 0 ? Math.Round(curSucceeded * 100.0 / curTotal, 1) : 100.0;
        var lastSuccRate = fallbackSuccRate;
        var succSeries = new List<double>(bucketCount);
        foreach (var b in buckets)
        {
            if (b.Count > 0)
            {
                lastSuccRate = Math.Round(b.Count(x => x.Status == "succeeded") * 100.0 / b.Count, 1);
            }
            succSeries.Add(lastSuccRate);
        }

        var fallbackP95Sec = curP95 is not null ? Math.Round(curP95.Value / 1000.0, 2) : 0.0;
        var lastP95Sec = fallbackP95Sec;
        var p95Series = new List<double>(bucketCount);
        foreach (var b in buckets)
        {
            var durs = b.Where(x => x.DurationMs is >= 0).Select(x => x.DurationMs!.Value).OrderBy(x => x).ToList();
            var bp95 = OverviewConsolePolicy.Percentile95(durs);
            if (bp95 is not null)
            {
                lastP95Sec = Math.Round(bp95.Value / 1000.0, 2);
            }
            p95Series.Add(lastP95Sec);
        }

        var idSeries = buckets
            .Select(b => (double)b.Where(x => !string.IsNullOrWhiteSpace(x.RawUserId))
                .Select(x => x.RawUserId!)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Count())
            .ToList();

        var tokSeries = buckets.Select(b => (double)b.Sum(x => x.TotalTokens)).ToList();
        var costSeries = buckets
            .Select(b => (double)b.Where(x => x.CostStatus == OverviewConsolePolicy.CostStatusPriced && x.UsdAmount is not null)
                .Sum(x => x.UsdAmount!.Value))
            .ToList();

        return
        [
            OverviewConsolePolicy.ComputeRequestKpi(curTotal, prevTotal, spec.PeriodLabel, reqSeries),
            OverviewConsolePolicy.ComputeSuccessRateKpi(curTotal, curSucceeded, prevTotal, prevSucceeded, spec.PeriodLabel, succSeries),
            OverviewConsolePolicy.ComputeP95Kpi(curP95, prevP95, spec.PeriodLabel, p95Series),
            OverviewConsolePolicy.ComputeIdentityKpi(curIdentities, curCallers, prevIdentities, spec.PeriodLabel, idSeries),
            OverviewConsolePolicy.ComputeTokenKpi(curTokens, prevTokens, cacheSavings, spec.PeriodLabel, tokSeries),
            OverviewConsolePolicy.ComputeCostKpi(curTotal, curPriced.Count, curUsd, prevPriced.Count, prevUsd, spec.PeriodLabel, costSeries),
        ];
    }

    private static List<OverviewTrafficBucketDto> BuildTrafficBuckets(
        IReadOnlyList<LogSample> current,
        OverviewRangeSpec spec,
        DateTime fromUtc,
        DateTime toUtc)
    {
        var count = spec.TrafficBuckets;
        var totalTicks = Math.Max(1L, (toUtc - fromUtc).Ticks);
        var okCounts = new long[count];
        var errCounts = new long[count];

        foreach (var item in current)
        {
            var idx = ResolveBucketIndex(item.StartedAtUtc, fromUtc, totalTicks, count);
            if (item.Status == "succeeded")
                okCounts[idx] += 1;
            else if (item.Status == "failed")
                errCounts[idx] += 1;
        }

        var ChinaOffset = TimeSpan.FromHours(8);
        var result = new List<OverviewTrafficBucketDto>(count);
        for (var i = 0; i < count; i++)
        {
            var bucketStart = fromUtc.AddTicks(totalTicks * i / count) + ChinaOffset;
            var label = spec.Range == "24h"
                ? bucketStart.ToString("HH:mm", CultureInfo.InvariantCulture)
                : bucketStart.ToString("MM/dd", CultureInfo.InvariantCulture);
            result.Add(new OverviewTrafficBucketDto(label, okCounts[i], errCounts[i]));
        }

        return result;
    }

    private static int ResolveBucketIndex(DateTime? timestampUtc, DateTime fromUtc, long totalTicks, int bucketCount)
    {
        if (timestampUtc is null || bucketCount <= 1) return 0;
        var elapsed = (timestampUtc.Value - fromUtc).Ticks;
        if (elapsed <= 0) return 0;
        var idx = (int)(elapsed * bucketCount / totalTicks);
        return Math.Clamp(idx, 0, bucketCount - 1);
    }

    private static (string Key, string Label) ResolveKeyBucketLabel(
        string? serviceKeyId,
        string? serviceKeyPrefix,
        IReadOnlyDictionary<string, string> keyNamesById)
    {
        if (!string.IsNullOrWhiteSpace(serviceKeyId))
        {
            if (keyNamesById.TryGetValue(serviceKeyId, out var name) && !string.IsNullOrWhiteSpace(name))
            {
                return (serviceKeyId, name);
            }
            var fallback = !string.IsNullOrWhiteSpace(serviceKeyPrefix) ? serviceKeyPrefix : "受管接入密钥";
            return (serviceKeyId, fallback);
        }

        if (!string.IsNullOrWhiteSpace(serviceKeyPrefix))
        {
            return ($"pfx:{serviceKeyPrefix}", serviceKeyPrefix);
        }

        return ("internal-or-untagged", "内部直连身份");
    }

    private static (
        List<OverviewUpstreamHealthDto> Upstreams,
        List<OverviewTodoCandidate> Todos,
        HashSet<string> AlertedPlatformIds)
        EvaluateProvidersAndTodos(
            IReadOnlyList<BsonDocument> platformDocs,
            IReadOnlyList<LogSample> currentLogs,
            IConfiguration config,
            DateTime nowUtc)
    {
        var todos = new List<OverviewTodoCandidate>();
        var alertedIds = new HashSet<string>(StringComparer.Ordinal);
        var logsByPlatform = currentLogs
            .Where(x => !string.IsNullOrWhiteSpace(x.PlatformId))
            .GroupBy(x => x.PlatformId!, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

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
            var platformLogs = logsByPlatform.GetValueOrDefault(id) ?? [];
            var totalCalls = platformLogs.LongCount();
            var failedCalls = platformLogs.LongCount(x => x.Status == "failed");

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
                var topCaller = platformLogs
                    .Where(x => x.Status == "failed" && !string.IsNullOrWhiteSpace(x.CallerCode))
                    .GroupBy(x => x.CallerCode!, StringComparer.OrdinalIgnoreCase)
                    .OrderByDescending(g => g.Count())
                    .Select(g => g.Key)
                    .FirstOrDefault();
                if (!string.IsNullOrWhiteSpace(topCaller))
                    descParts.Add($"影响 {topCaller}");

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

        var orderedUpstreams = upstreamsWithCalls
            .OrderBy(x => x.Dto.Ok ? 1 : 0)
            .ThenByDescending(x => x.Calls)
            .ThenBy(x => x.Dto.Name, StringComparer.OrdinalIgnoreCase)
            .Take(8)
            .Select(x => x.Dto)
            .ToList();

        return (orderedUpstreams, todos, alertedIds);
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
        IReadOnlyList<LogSample> currentLogs,
        IReadOnlySet<string> alertedPlatformIds,
        DateTime nowUtc)
    {
        if (currentLogs.Count == 0) return null;

        var failed = currentLogs
            .Where(x => x.Status == "failed" && (x.PlatformId is null || !alertedPlatformIds.Contains(x.PlatformId)))
            .ToList();
        if (failed.Count == 0) return null;

        var rateLimited = failed.Where(x => x.StatusCode == 429).ToList();
        var latestFailedAt = failed
            .Where(x => x.StartedAtUtc is not null)
            .Select(x => x.StartedAtUtc)
            .OrderByDescending(x => x)
            .FirstOrDefault();
        var topCaller = failed
            .Where(x => !string.IsNullOrWhiteSpace(x.CallerCode))
            .GroupBy(x => x.CallerCode!, StringComparer.OrdinalIgnoreCase)
            .OrderByDescending(g => g.Count())
            .Select(g => g.Key)
            .FirstOrDefault();

        if (rateLimited.Count >= 3)
        {
            var topPlatform = rateLimited
                .Where(x => !string.IsNullOrWhiteSpace(x.PlatformName))
                .GroupBy(x => x.PlatformName!, StringComparer.OrdinalIgnoreCase)
                .OrderByDescending(g => g.Count())
                .Select(g => g.Key)
                .FirstOrDefault();
            var title = !string.IsNullOrWhiteSpace(topPlatform)
                ? $"{topPlatform} 近期触发限流"
                : "上游近期触发限流";
            var desc = !string.IsNullOrWhiteSpace(topCaller)
                ? $"{rateLimited.Count} 次 429 限流，影响 {topCaller}"
                : $"共观测到 {rateLimited.Count} 次 429 限流请求";

            return new OverviewTodoCandidate(
                Tone: rateLimited.Count >= 20 ? "err" : "warn",
                CategoryOrder: 2,
                ImpactScore: rateLimited.Count,
                Title: title,
                Desc: desc,
                When: OverviewConsolePolicy.FormatRelativeWhen(latestFailedAt, nowUtc),
                To: "/logs?status=failed");
        }

        var failRate = failed.Count * 100.0 / currentLogs.Count;
        if (failed.Count >= 5 || (failed.Count >= 3 && failRate >= 5.0))
        {
            var tone = failRate >= 10.0 || failed.Count >= 20 ? "err" : "warn";
            var desc = !string.IsNullOrWhiteSpace(topCaller)
                ? $"{failed.Count} 次调用失败，影响 {topCaller}"
                : $"当前范围共 {failed.Count} 次请求调用失败";

            return new OverviewTodoCandidate(
                Tone: tone,
                CategoryOrder: 2,
                ImpactScore: failed.Count,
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
