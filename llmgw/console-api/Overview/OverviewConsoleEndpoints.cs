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

public static class OverviewConsoleEndpoints
{
    private const int CursorBatchSize = 2000;
    private const int WindowDurationReservoirCapacity = 32_768;
    private const int BucketDurationReservoirCapacity = 4_096;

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

            // 流式游标聚合（BatchSize=2000）：先剥离大体积请求/响应正文，再统一走 GatewaySpend (WithAmounts + ForUsdSummary)，
            // 确保概览 KPI、费用可信度与消费日历、请求记录完全同源（优先采用上游回报金额并应用公开参考价修正）。
            var currentAcc = new CurrentWindowAccumulator(spec, currentFromUtc, nowUtc, keyNamesById);
            var anomalyWindowCutoffUtc = nowUtc.AddMinutes(-10);
            var recentAnomalyAcc = new FailureDiagnosisPolicy.StreamingAnomalyWindow(
                nowUtc,
                windowMinutes: 10,
                minFailures: 5,
                minFailureRatePercent: 15,
                includeBusinessInput: false);
            using (var curCursor = await logs.Aggregate(new AggregateOptions { BatchSize = CursorBatchSize })
                       .Match(currentFilter)
                       .AppendStage<BsonDocument>(LogTaskQuery.SummaryPreProjectStage)
                       .WithAmounts()
                       .AppendStage<BsonDocument>(GatewaySpend.ForUsdSummary())
                       .ToCursorAsync(ct))
            {
                while (await curCursor.MoveNextAsync(ct))
                {
                    foreach (var doc in curCursor.Current)
                    {
                        if (OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                                doc.AsNullableBool("IsHealthProbe"),
                                doc.AsNullableString("RequestPurpose")))
                        {
                            continue;
                        }
                        var sample = ParseLogSample(doc);
                        currentAcc.Add(sample);
                        if (sample.StartedAtUtc is { } startedUtc && startedUtc >= anomalyWindowCutoffUtc)
                        {
                            var callerCode = sample.CallerCode ?? string.Empty;
                            var callerDisp = doc.AsNullableString("AppCallerCodeDisplayName")?.Trim();
                            recentAnomalyAcc.Add(new AnomalySample(
                                StartedAtUtc: startedUtc,
                                CallerCode: callerCode,
                                CallerDisplayName: string.IsNullOrWhiteSpace(callerDisp) ? callerCode : callerDisp,
                                IsFailed: sample.Status == "failed",
                                Provider: doc.AsNullableString("Provider"),
                                StatusCode: sample.StatusCode,
                                Error: doc.AsNullableString("Error"),
                                IsFallback: doc.AsNullableBool("IsFallback") == true));
                        }
                    }
                }
            }

            var prevAcc = new PrevWindowAccumulator();
            using (var prevCursor = await logs.Aggregate(new AggregateOptions { BatchSize = CursorBatchSize })
                       .Match(prevFilter)
                       .AppendStage<BsonDocument>(LogTaskQuery.SummaryPreProjectStage)
                       .WithAmounts()
                       .AppendStage<BsonDocument>(GatewaySpend.ForUsdSummary())
                       .ToCursorAsync(ct))
            {
                while (await prevCursor.MoveNextAsync(ct))
                {
                    foreach (var doc in prevCursor.Current)
                    {
                        if (OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                                doc.AsNullableBool("IsHealthProbe"),
                                doc.AsNullableString("RequestPurpose")))
                        {
                            continue;
                        }
                        prevAcc.Add(ParseLogSample(doc));
                    }
                }
            }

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

            // ── 1 & 2. 六项 KPI 与小走势（12–16 点）──
            var kpis = currentAcc.BuildKpis(prevAcc, spec);

            // ── 3. 请求量成败分桶柱图 ──
            var traffic = currentAcc.BuildTrafficBuckets(spec, currentFromUtc, nowUtc);
            var axisLabels = OverviewConsolePolicy.BuildAxisLabels(spec.Range, currentFromUtc, nowUtc);

            // ── 4. 最近请求（最多 20 条，仅 LogsRead 可见）──
            var recent = new List<OverviewRecentDto>();
            if (canReadRecentRequests)
            {
                var recentDocs = await logs.Aggregate()
                    .Match(currentFilter)
                    .Sort(Builders<BsonDocument>.Sort.Descending("StartedAt"))
                    .Limit(30)
                    .AppendStage<BsonDocument>(LogTaskQuery.SummaryPreProjectStage)
                    .WithAmounts()
                    .AppendStage<BsonDocument>(GatewaySpend.ForUsdSummary())
                    .ToListAsync(ct);
                recentDocs = recentDocs
                    .Where(d => !OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                        d.AsNullableBool("IsHealthProbe"),
                        d.AsNullableString("RequestPurpose")))
                    .Take(20)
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
                    var isFailed = string.Equals(sample.Status, "failed", StringComparison.OrdinalIgnoreCase);
                    var resultPhrase = isFailed
                        ? FailureDiagnosisPolicy.Classify(
                            doc.AsNullableString("Provider"),
                            doc.AsNullableInt("StatusCode"),
                            doc.AsNullableString("Error"),
                            doc.AsNullableBool("IsFallback") == true).ShortLabel
                        : OverviewConsolePolicy.FormatResultPhrase(
                            sample.Status,
                            doc.AsNullableInt("StatusCode"),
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
                        Ms: OverviewConsolePolicy.FormatDurationMs(sample.DurationMs),
                        Cost: sample.UsdAmount is null && RequestSpend.Read(doc)?.Cny is { } cnyVal
                            ? string.Create(CultureInfo.InvariantCulture, $"¥{cnyVal:0.00}")
                            : OverviewConsolePolicy.FormatRecentCost(ok, sample.CostStatus, sample.UsdAmount)));
                }
            }

            // ── 5. 调用分布四维（caller / model / identity / key）──
            var distribution = currentAcc.BuildDistribution();

            // ── 6. 费用可信度（priced / unpriced / unreconciled）──
            var trust = new OverviewTrustDto(
                Priced: currentAcc.PricedCount,
                Unpriced: currentAcc.UnpricedCount,
                Unreconciled: currentAcc.UnreconciledCount);

            // ── 7. 供应方健康与需要处理（todos 最多 3 条；异常上游计数在 Take(8) 截断前统计）──
            var (upstreams, totalUnhealthyUpstreams, providerTodos, alertedPlatformIds) = EvaluateProvidersAndTodos(
                allPlatformDocs,
                currentAcc.PlatformStatsById,
                config,
                nowUtc);

            var todoCandidates = new List<OverviewTodoCandidate>(providerTodos);

            // 待办 (1b)：定时健康探测或密钥巡检连续失败告警（llmgw_key_loop_alerts）
            var openAlertDocs = await keyLoopAlerts.Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                    Builders<BsonDocument>.Filter.Eq("Status", "open")))
                .Sort(Builders<BsonDocument>.Sort.Descending("UpdatedAt"))
                .Limit(20)
                .ToListAsync(ct);

            foreach (var alertDoc in openAlertDocs)
            {
                var targetType = alertDoc.GetStringOrEmpty("TargetType");
                var targetId = alertDoc.GetStringOrEmpty("TargetId");
                if (targetType == "platform" && alertedPlatformIds.Contains(targetId))
                {
                    continue;
                }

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

            // 待办 (2)：上游近期限流或调用失败激增
            var failureTodo = EvaluateFailureOrRateLimitTodo(
                currentAcc.Total,
                currentAcc.PlatformStatsById,
                alertedPlatformIds,
                nowUtc);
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
                if (currentAcc.Total > 0 && currentAcc.UnpricedCount > 0)
                {
                    var unpricedPct = Math.Clamp(
                        (int)Math.Round(currentAcc.UnpricedCount * 100m / currentAcc.Total, MidpointRounding.AwayFromZero),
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
                    ImpactScore: Math.Max(enabledUnpricedModels, currentAcc.UnpricedCount),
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

            // ── 7b. 近 10 分钟同类异常主动聚合雷达（全量流式累计，过滤单次抖动与正常取消保护）──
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
                Health: health,
                AnomalyBanner: anomalyBanner);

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

    /// <summary>
    /// 有界蓄水池采样器：样本数 <= capacity 时保留 100% 精确样本，超出超大流量时按 Algorithm R 等概率保留 capacity 个耗时值，避免无界内存增长。
    /// </summary>
    private sealed class DurationReservoir(int capacity)
    {
        private readonly List<long> _values = new();
        private long _seen;
        private uint _rng = 0x9E3779B9u;

        public void Add(long durationMs)
        {
            _seen++;
            if (_values.Count < capacity)
            {
                _values.Add(durationMs);
                return;
            }
            // xorshift32 确定性无锁采样
            _rng ^= _rng << 13;
            _rng ^= _rng >> 17;
            _rng ^= _rng << 5;
            var slot = (long)(_rng % (ulong)_seen);
            if (slot < capacity)
            {
                _values[(int)slot] = durationMs;
            }
        }

        public long? ComputeP95()
        {
            if (_values.Count == 0) return null;
            _values.Sort();
            return OverviewConsolePolicy.Percentile95(_values);
        }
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

    private sealed class PrevWindowAccumulator
    {
        public long Total { get; private set; }
        public long Succeeded { get; private set; }
        public long Tokens { get; private set; }
        public int PricedCount { get; private set; }
        public decimal Usd { get; private set; }
        public HashSet<string> Identities { get; } = new(StringComparer.OrdinalIgnoreCase);
        public DurationReservoir Durations { get; } = new(WindowDurationReservoirCapacity);

        public void Add(LogSample x)
        {
            Total++;
            if (x.Status == "succeeded") Succeeded++;
            if (x.DurationMs is >= 0) Durations.Add(x.DurationMs.Value);
            if (!string.IsNullOrWhiteSpace(x.RawUserId)) Identities.Add(x.RawUserId!);
            Tokens += x.TotalTokens;
            if (x.CostStatus == OverviewConsolePolicy.CostStatusPriced && x.UsdAmount is not null)
            {
                PricedCount++;
                Usd += x.UsdAmount.Value;
            }
        }
    }

    private sealed class CurrentWindowAccumulator
    {
        private readonly DateTime _fromUtc;
        private readonly long _totalTicks;
        private readonly int _sparkBucketCount;
        private readonly int _trafficBucketCount;
        private readonly IReadOnlyDictionary<string, string> _keyNamesById;

        private readonly long[] _sparkTotal;
        private readonly long[] _sparkSucceeded;
        private readonly long[] _sparkTokens;
        private readonly decimal[] _sparkUsd;
        private readonly HashSet<string>[] _sparkUsers;
        private readonly DurationReservoir[] _sparkDurations;

        private readonly long[] _trafficOk;
        private readonly long[] _trafficErr;

        private readonly Dictionary<string, long> _callerCounts = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, long> _modelCounts = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, long> _identityCounts = new(StringComparer.Ordinal);
        private readonly Dictionary<string, (string Label, long Count)> _keyCounts = new(StringComparer.OrdinalIgnoreCase);

        public long Total { get; private set; }
        public long Succeeded { get; private set; }
        public long Tokens { get; private set; }
        public decimal CacheSavings { get; private set; }
        public long PricedCount { get; private set; }
        public decimal Usd { get; private set; }
        public long UnpricedCount { get; private set; }
        public long UnreconciledCount { get; private set; }
        public HashSet<string> Identities { get; } = new(StringComparer.OrdinalIgnoreCase);
        public HashSet<string> Callers { get; } = new(StringComparer.OrdinalIgnoreCase);
        public DurationReservoir Durations { get; } = new(WindowDurationReservoirCapacity);
        public Dictionary<string, PlatformWindowStats> PlatformStatsById { get; } = new(StringComparer.Ordinal);

        public CurrentWindowAccumulator(
            OverviewRangeSpec spec,
            DateTime fromUtc,
            DateTime toUtc,
            IReadOnlyDictionary<string, string> keyNamesById)
        {
            _fromUtc = fromUtc;
            _totalTicks = Math.Max(1L, (toUtc - fromUtc).Ticks);
            _sparkBucketCount = spec.SparkBuckets;
            _trafficBucketCount = spec.TrafficBuckets;
            _keyNamesById = keyNamesById;

            _sparkTotal = new long[_sparkBucketCount];
            _sparkSucceeded = new long[_sparkBucketCount];
            _sparkTokens = new long[_sparkBucketCount];
            _sparkUsd = new decimal[_sparkBucketCount];
            _sparkUsers = Enumerable.Range(0, _sparkBucketCount).Select(_ => new HashSet<string>(StringComparer.OrdinalIgnoreCase)).ToArray();
            _sparkDurations = Enumerable.Range(0, _sparkBucketCount).Select(_ => new DurationReservoir(BucketDurationReservoirCapacity)).ToArray();

            _trafficOk = new long[_trafficBucketCount];
            _trafficErr = new long[_trafficBucketCount];
        }

        public void Add(LogSample x)
        {
            Total++;
            var isOk = x.Status == "succeeded";
            var isErr = x.Status == "failed";
            if (isOk) Succeeded++;
            if (x.DurationMs is >= 0) Durations.Add(x.DurationMs.Value);
            if (!string.IsNullOrWhiteSpace(x.RawUserId)) Identities.Add(x.RawUserId!);
            if (!string.IsNullOrWhiteSpace(x.CallerCode)) Callers.Add(x.CallerCode!);

            Tokens += x.TotalTokens;
            CacheSavings += x.CacheSavingsUsd;

            var isPriced = x.CostStatus == OverviewConsolePolicy.CostStatusPriced;
            if (isPriced)
            {
                PricedCount++;
                if (x.UsdAmount is not null) Usd += x.UsdAmount.Value;
            }
            else if (x.CostStatus is OverviewConsolePolicy.CostStatusUnpriced or OverviewConsolePolicy.CostStatusStaleCurrency)
            {
                UnpricedCount++;
            }

            if (!string.Equals(x.ReconciliationStatus, "reconciled", StringComparison.OrdinalIgnoreCase))
            {
                UnreconciledCount++;
            }

            // Spark buckets
            var sIdx = ResolveBucketIndex(x.StartedAtUtc, _fromUtc, _totalTicks, _sparkBucketCount);
            _sparkTotal[sIdx]++;
            if (isOk) _sparkSucceeded[sIdx]++;
            if (x.DurationMs is >= 0) _sparkDurations[sIdx].Add(x.DurationMs.Value);
            if (!string.IsNullOrWhiteSpace(x.RawUserId)) _sparkUsers[sIdx].Add(x.RawUserId!);
            _sparkTokens[sIdx] += x.TotalTokens;
            if (isPriced && x.UsdAmount is not null) _sparkUsd[sIdx] += x.UsdAmount.Value;

            // Traffic buckets
            var tIdx = ResolveBucketIndex(x.StartedAtUtc, _fromUtc, _totalTicks, _trafficBucketCount);
            if (isOk) _trafficOk[tIdx]++;
            else if (isErr) _trafficErr[tIdx]++;

            // Four-dimensional distribution
            if (!string.IsNullOrWhiteSpace(x.CallerCode))
            {
                _callerCounts[x.CallerCode!] = _callerCounts.GetValueOrDefault(x.CallerCode!) + 1;
            }
            if (!string.IsNullOrWhiteSpace(x.ModelName))
            {
                _modelCounts[x.ModelName!] = _modelCounts.GetValueOrDefault(x.ModelName!) + 1;
            }
            var maskedId = OverviewConsolePolicy.MaskIdentity(x.RawUserId);
            if (!string.IsNullOrWhiteSpace(maskedId))
            {
                _identityCounts[maskedId!] = _identityCounts.GetValueOrDefault(maskedId!) + 1;
            }
            var keyBucket = ResolveKeyBucketLabel(x.ServiceKeyId, x.ServiceKeyPrefix, _keyNamesById);
            if (!string.IsNullOrWhiteSpace(keyBucket.Key))
            {
                if (_keyCounts.TryGetValue(keyBucket.Key, out var existing))
                    _keyCounts[keyBucket.Key] = (existing.Label, existing.Count + 1);
                else
                    _keyCounts[keyBucket.Key] = (keyBucket.Label, 1);
            }

            // Per-platform call & failure statistics (empty key for logs without PlatformId)
            var pKey = x.PlatformId ?? string.Empty;
            if (!PlatformStatsById.TryGetValue(pKey, out var pStats))
            {
                pStats = new PlatformWindowStats();
                PlatformStatsById[pKey] = pStats;
            }
            pStats.TotalCalls++;
            if (isErr)
            {
                pStats.FailedCalls++;
                if (x.StartedAtUtc is not null && (pStats.LatestFailedAt is null || x.StartedAtUtc > pStats.LatestFailedAt))
                {
                    pStats.LatestFailedAt = x.StartedAtUtc;
                }
                if (!string.IsNullOrWhiteSpace(x.CallerCode))
                {
                    pStats.FailedCallerCounts[x.CallerCode!] = pStats.FailedCallerCounts.GetValueOrDefault(x.CallerCode!) + 1;
                }
                if (x.StatusCode == 429)
                {
                    pStats.RateLimitedCalls++;
                    if (!string.IsNullOrWhiteSpace(x.PlatformName))
                    {
                        pStats.RateLimitedPlatformNames[x.PlatformName!] = pStats.RateLimitedPlatformNames.GetValueOrDefault(x.PlatformName!) + 1;
                    }
                }
            }
        }

        public List<OverviewKpiDto> BuildKpis(PrevWindowAccumulator prev, OverviewRangeSpec spec)
        {
            var curP95 = Durations.ComputeP95();
            var prevP95 = prev.Durations.ComputeP95();

            var reqSeries = _sparkTotal.Select(c => (double)c).ToList();

            var fallbackSuccRate = Total > 0 ? Math.Round(Succeeded * 100.0 / Total, 1) : 100.0;
            var lastSuccRate = fallbackSuccRate;
            var succSeries = new List<double>(_sparkBucketCount);
            for (var i = 0; i < _sparkBucketCount; i++)
            {
                if (_sparkTotal[i] > 0)
                {
                    lastSuccRate = Math.Round(_sparkSucceeded[i] * 100.0 / _sparkTotal[i], 1);
                }
                succSeries.Add(lastSuccRate);
            }

            var fallbackP95Sec = curP95 is not null ? Math.Round(curP95.Value / 1000.0, 2) : 0.0;
            var lastP95Sec = fallbackP95Sec;
            var p95Series = new List<double>(_sparkBucketCount);
            for (var i = 0; i < _sparkBucketCount; i++)
            {
                var bp95 = _sparkDurations[i].ComputeP95();
                if (bp95 is not null)
                {
                    lastP95Sec = Math.Round(bp95.Value / 1000.0, 2);
                }
                p95Series.Add(lastP95Sec);
            }

            var idSeries = _sparkUsers.Select(u => (double)u.Count).ToList();
            var tokSeries = _sparkTokens.Select(t => (double)t).ToList();
            var costSeries = _sparkUsd.Select(c => (double)c).ToList();

            return
            [
                OverviewConsolePolicy.ComputeRequestKpi(Total, prev.Total, spec.PeriodLabel, reqSeries),
                OverviewConsolePolicy.ComputeSuccessRateKpi(Total, Succeeded, prev.Total, prev.Succeeded, spec.PeriodLabel, succSeries),
                OverviewConsolePolicy.ComputeP95Kpi(curP95, prevP95, spec.PeriodLabel, p95Series),
                OverviewConsolePolicy.ComputeIdentityKpi(Identities.Count, Callers.Count, prev.Identities.Count, spec.PeriodLabel, idSeries),
                OverviewConsolePolicy.ComputeTokenKpi(Tokens, prev.Tokens, CacheSavings, spec.PeriodLabel, tokSeries),
                OverviewConsolePolicy.ComputeCostKpi(Total, (int)Math.Min(int.MaxValue, PricedCount), Usd, prev.PricedCount, prev.Usd, spec.PeriodLabel, costSeries),
            ];
        }

        public List<OverviewTrafficBucketDto> BuildTrafficBuckets(OverviewRangeSpec spec, DateTime fromUtc, DateTime toUtc)
        {
            var count = _trafficBucketCount;
            var totalTicks = Math.Max(1L, (toUtc - fromUtc).Ticks);
            var chinaOffset = TimeSpan.FromHours(8);
            var result = new List<OverviewTrafficBucketDto>(count);
            for (var i = 0; i < count; i++)
            {
                var bucketStart = fromUtc.AddTicks(totalTicks * i / count) + chinaOffset;
                var label = spec.Range == "24h"
                    ? bucketStart.ToString("HH:mm", CultureInfo.InvariantCulture)
                    : bucketStart.ToString("MM/dd", CultureInfo.InvariantCulture);
                result.Add(new OverviewTrafficBucketDto(label, _trafficOk[i], _trafficErr[i]));
            }
            return result;
        }

        public OverviewDistributionDto BuildDistribution()
        {
            var callerGroups = _callerCounts.Select(kv => (Key: kv.Key, Label: kv.Key, Count: kv.Value));
            var modelGroups = _modelCounts.Select(kv => (Key: kv.Key, Label: kv.Key, Count: kv.Value));
            var identityGroups = _identityCounts.Select(kv => (Key: kv.Key, Label: kv.Key, Count: kv.Value));
            var keyGroups = _keyCounts.Select(kv => (Key: kv.Key, Label: kv.Value.Label, Count: kv.Value.Count));

            return new OverviewDistributionDto(
                Caller: OverviewConsolePolicy.BuildDistribution(callerGroups, "个调用方", topCount: 3),
                Model: OverviewConsolePolicy.BuildDistribution(modelGroups, "个型号", topCount: 3),
                Identity: OverviewConsolePolicy.BuildDistribution(identityGroups, "个身份", topCount: 3),
                Key: OverviewConsolePolicy.BuildDistribution(keyGroups, "把密钥", topCount: 3));
        }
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

    public static (
        List<OverviewUpstreamHealthDto> Upstreams,
        int TotalUnhealthyCount,
        List<OverviewTodoCandidate> Todos,
        HashSet<string> AlertedPlatformIds)
        EvaluateProvidersAndTodos(
            IReadOnlyList<BsonDocument> platformDocs,
            IReadOnlyDictionary<string, PlatformWindowStats> platformStatsById,
            IConfiguration config,
            DateTime nowUtc)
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
        DateTime nowUtc)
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
            {
                continue;
            }
            failedCount += stats.FailedCalls;
            rateLimitedCount += stats.RateLimitedCalls;
            if (stats.LatestFailedAt is not null && (latestFailedAt is null || stats.LatestFailedAt > latestFailedAt))
            {
                latestFailedAt = stats.LatestFailedAt;
            }
            foreach (var (caller, cnt) in stats.FailedCallerCounts)
            {
                callerCounts[caller] = callerCounts.GetValueOrDefault(caller) + cnt;
            }
            foreach (var (pName, cnt) in stats.RateLimitedPlatformNames)
            {
                rateLimitedPlatforms[pName] = rateLimitedPlatforms.GetValueOrDefault(pName) + cnt;
            }
        }

        if (failedCount == 0) return null;

        var topCaller = callerCounts
            .OrderByDescending(kv => kv.Value)
            .Select(kv => kv.Key)
            .FirstOrDefault();

        if (rateLimitedCount >= 3)
        {
            var topPlatform = rateLimitedPlatforms
                .OrderByDescending(kv => kv.Value)
                .Select(kv => kv.Key)
                .FirstOrDefault();
            var title = !string.IsNullOrWhiteSpace(topPlatform)
                ? $"{topPlatform} 近期触发限流"
                : "上游近期触发限流";
            var desc = !string.IsNullOrWhiteSpace(topCaller)
                ? $"{rateLimitedCount} 次 429 限流，影响 {topCaller}"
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
            var desc = !string.IsNullOrWhiteSpace(topCaller)
                ? $"{failedCount} 次调用失败，影响 {topCaller}"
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
