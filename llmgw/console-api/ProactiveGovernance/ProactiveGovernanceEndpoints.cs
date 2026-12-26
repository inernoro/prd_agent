using System.Diagnostics;
using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Alerts;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Costs;
using PrdAgent.LlmGw.KeyLoop;
using PrdAgent.LlmGw.KeyPockets;
using PrdAgent.LlmGw.Logs;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Overview;
using PrdAgent.LlmGw.Provisioning;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.ProactiveGovernance;

public sealed class FailoverReadinessItemDto
{
    public string CallerCode { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public long Calls7d { get; set; }
    public string? LogicalModelId { get; set; }
    public string? LogicalModelPublicId { get; set; }
    public string? LogicalModelName { get; set; }
    public bool HasBackupKey { get; set; }
    public bool HasBackupRoute { get; set; }
    /// <summary>ready | missing_backup_key | missing_backup_route | missing_both | unbound</summary>
    public string Status { get; set; } = "ready";
    public string StatusText { get; set; } = "";
    public string ActionLabel { get; set; } = "";
    public string ActionTo { get; set; } = "";
    public string? LastDrillAt { get; set; }
    public bool? LastDrillOk { get; set; }
}

public sealed class FailoverReadinessResponseDto
{
    public int TotalChecked { get; set; }
    public int ReadyCount { get; set; }
    public int NeedsAttentionCount { get; set; }
    public List<FailoverReadinessItemDto> Items { get; set; } = new();
}

public sealed class FailoverDrillRequestDto
{
    public string? CallerCode { get; set; }
}

public sealed class FailoverDrillStepDto
{
    public string Key { get; set; } = "";
    public string Title { get; set; } = "";
    public string Detail { get; set; } = "";
    public bool Ok { get; set; }
    public bool Skipped { get; set; }
    public long? ElapsedMs { get; set; }
    public string ResultText { get; set; } = "";
    public string? FixTo { get; set; }
}

public sealed class FailoverDrillResultDto
{
    public string CallerCode { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public bool AllPassed { get; set; }
    public string Summary { get; set; } = "";
    public string RanAt { get; set; } = "";
    public List<FailoverDrillStepDto> Steps { get; set; } = new();
}

public sealed class UnpricedModelCandidateDto
{
    public string? ModelId { get; set; }
    public string ModelName { get; set; } = "";
    public string? DisplayName { get; set; }
    public string? PlatformId { get; set; }
    public string? PlatformName { get; set; }
    public long Calls30d { get; set; }
    public decimal? SuggestedInputPricePerMillion { get; set; }
    public decimal? SuggestedOutputPricePerMillion { get; set; }
    public string? ReferenceSource { get; set; }
    public bool CanApplyDirectly { get; set; }
}

public sealed class UnpricedModelsResponseDto
{
    public long TotalRequests30d { get; set; }
    public long PricedRequests30d { get; set; }
    public long UnpricedRequests30d { get; set; }
    public double CoveragePercent { get; set; }
    public List<UnpricedModelCandidateDto> Items { get; set; } = new();
}

public sealed class ApplyReferencePriceItemDto
{
    public string? ModelId { get; set; }
    public string? ModelName { get; set; }
    public string? PlatformId { get; set; }
    public decimal InputPricePerMillion { get; set; }
    public decimal OutputPricePerMillion { get; set; }
}

public sealed class ApplyReferencePricesRequestDto
{
    public List<ApplyReferencePriceItemDto>? Items { get; set; }
}

public sealed class ApplyReferencePricesResultDto
{
    public int UpdatedCount { get; set; }
    public int SkippedCount { get; set; }
    public string Message { get; set; } = "";
}

/// <summary>
/// 主动治理二期端点：防中断检查、一键无损备用演练、缺单价常用模型一键按参考价补齐。
/// </summary>
public static class ProactiveGovernanceEndpoints
{
    public const string DrillsCollectionName = "llmgw_readiness_drills";

    public static IServiceCollection AddProactiveGovernance(
        this IServiceCollection services,
        IMongoDatabase gatewayDatabase)
    {
        services.AddHostedService(sp => new AnomalyBarkAlertWorker(
            gatewayDatabase,
            sp.GetRequiredService<BarkAlertConsoleService>(),
            sp.GetRequiredService<ILogger<AnomalyBarkAlertWorker>>()));
        return services;
    }

    public static void MapProactiveGovernanceEndpoints(
        this WebApplication app,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        IConfiguration config,
        JsonSerializerOptions jsonOptions,
        string internalTenantId)
    {
        app.MapGet("/gw/governance/failover-readiness", async (HttpContext http) =>
        {
            var ct = http.RequestAborted;
            var result = await BuildReadinessAsync(http, gatewayDatabase, mapDatabase, internalTenantId, ct);
            return Results.Json(ApiEnvelope<FailoverReadinessResponseDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("UsageRead");

        app.MapPost("/gw/governance/failover-drill", async (
            HttpContext http,
            UpstreamTestInvoker invoker,
            BarkAlertConsoleService barkService) =>
        {
            var ct = http.RequestAborted;
            FailoverDrillRequestDto? body = null;
            if (http.Request.ContentLength is > 0)
            {
                using var reader = new StreamReader(http.Request.Body, leaveOpen: true);
                var raw = await reader.ReadToEndAsync(ct);
                if (!string.IsNullOrWhiteSpace(raw))
                {
                    try { body = JsonSerializer.Deserialize<FailoverDrillRequestDto>(raw, jsonOptions); }
                    catch (JsonException)
                    {
                        return Results.Json(ApiEnvelope<object>.Fail("INVALID_JSON", "请求体格式不正确"), jsonOptions, statusCode: 400);
                    }
                }
            }

            var result = await RunNonDestructiveDrillAsync(
                http, body?.CallerCode, gatewayDatabase, mapDatabase, config, internalTenantId, invoker, barkService, ct);
            return Results.Json(ApiEnvelope<FailoverDrillResultDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("ConfigWrite");

        app.MapGet("/gw/usage/unpriced-models", async (HttpContext http) =>
        {
            var ct = http.RequestAborted;
            var result = await BuildUnpricedModelsAsync(http, gatewayDatabase, mapDatabase, internalTenantId, ct);
            return Results.Json(ApiEnvelope<UnpricedModelsResponseDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("UsageRead");

        app.MapPost("/gw/usage/apply-reference-prices", async (HttpContext http) =>
        {
            var ct = http.RequestAborted;
            ApplyReferencePricesRequestDto? body = null;
            using (var reader = new StreamReader(http.Request.Body, leaveOpen: true))
            {
                var raw = await reader.ReadToEndAsync(ct);
                if (!string.IsNullOrWhiteSpace(raw))
                {
                    try { body = JsonSerializer.Deserialize<ApplyReferencePricesRequestDto>(raw, jsonOptions); }
                    catch (JsonException)
                    {
                        return Results.Json(ApiEnvelope<object>.Fail("INVALID_JSON", "请求体格式不正确"), jsonOptions, statusCode: 400);
                    }
                }
            }

            if (body?.Items is null || body.Items.Count == 0)
            {
                return Results.Json(ApiEnvelope<object>.Fail("INVALID_INPUT", "请至少选择一个需要补齐单价的模型。"), jsonOptions, statusCode: 400);
            }

            if (body.Items.Count > 50)
            {
                return Results.Json(ApiEnvelope<object>.Fail("TOO_MANY_ITEMS", "单次最多批量补齐 50 个模型单价。"), jsonOptions, statusCode: 400);
            }

            var result = await ApplyReferencePricesAsync(http, body.Items, gatewayDatabase, mapDatabase, internalTenantId, ct);
            return Results.Json(ApiEnvelope<ApplyReferencePricesResultDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("ConfigWrite");
    }

    private static async Task<FailoverReadinessResponseDto> BuildReadinessAsync(
        HttpContext http,
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string internalTenantId,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
        var nowUtc = DateTime.UtcNow;
        var from7d = nowUtc.AddDays(-7);

        var logsCol = gatewayDb.GetCollection<BsonDocument>("llmrequestlogs");
        var callersCol = gatewayDb.GetCollection<BsonDocument>("llmgw_app_callers");
        var logicalCol = gatewayDb.GetCollection<BsonDocument>("llmgw_logical_models");
        var offeringsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_model_offerings");
        var gwModelsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_models");
        var mapModelsCol = mapDb.GetCollection<BsonDocument>("llmmodels");
        var pocketsCol = gatewayDb.GetCollection<BsonDocument>(PocketSchedulePolicy.CollectionName);
        var drillsCol = gatewayDb.GetCollection<BsonDocument>(DrillsCollectionName);

        // 1. 统计近 7 天最常用业务调用方（按调用次数降序 Top 12）
        var fb = Builders<BsonDocument>.Filter;
        var logFilter = TenantAccess.FilterTeamScope(http, fb.And(
            fb.Gte("StartedAt", from7d),
            fb.Lt("StartedAt", nowUtc),
            fb.Ne("IsHealthProbe", true),
            fb.Nin("RequestPurpose", OverviewConsolePolicy.ExcludedRequestPurposes),
            fb.Exists("AppCallerCode", true),
            fb.Ne("AppCallerCode", BsonNull.Value),
            fb.Ne("AppCallerCode", "")));

        var aggCallers = await logsCol.Aggregate()
            .Match(logFilter)
            .Group(new BsonDocument
            {
                { "_id", "$AppCallerCode" },
                { "Calls", new BsonDocument("$sum", 1) },
                { "DisplayName", new BsonDocument("$first", "$AppCallerCodeDisplayName") },
                { "LastLogicalModelId", new BsonDocument("$last", "$LogicalModelId") },
                { "LastLogicalPublicId", new BsonDocument("$last", "$LogicalModelPublicId") },
            })
            .Sort(new BsonDocument("Calls", -1))
            .Limit(12)
            .ToListAsync(ct);

        var registeredCallers = await callersCol.Find(TenantAccess.FilterTeamScope(http, fb.Empty))
            .Project(Builders<BsonDocument>.Projection
                .Include("AppCallerCode").Include("Title").Include("Enabled"))
            .ToListAsync(ct);

        var titleByCode = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var c in registeredCallers)
        {
            var code = c.GetStringOrEmpty("AppCallerCode").Trim();
            var title = c.AsNullableString("Title")?.Trim();
            if (code.Length > 0 && !string.IsNullOrWhiteSpace(title))
                titleByCode[code] = title;
        }

        // 若近 7 天暂无调用，则兜底列出已启用的已登记调用方（最多 8 个），确保新环境也能体检
        var callerRows = new List<(string Code, string DisplayName, long Calls, string? HintLogicalId, string? HintPublicId)>();
        foreach (var row in aggCallers)
        {
            var code = row.GetStringOrEmpty("_id").Trim();
            if (string.IsNullOrWhiteSpace(code)) continue;
            var disp = titleByCode.GetValueOrDefault(code)
                       ?? row.AsNullableString("DisplayName")?.Trim();
            if (string.IsNullOrWhiteSpace(disp)) disp = code;
            callerRows.Add((
                code,
                disp,
                row.AsNullableLong("Calls") ?? 0,
                row.AsNullableString("LastLogicalModelId")?.Trim(),
                row.AsNullableString("LastLogicalPublicId")?.Trim()));
        }

        if (callerRows.Count == 0)
        {
            foreach (var c in registeredCallers.Where(x => x.AsNullableBool("Enabled") != false).Take(8))
            {
                var code = c.GetStringOrEmpty("AppCallerCode").Trim();
                if (string.IsNullOrWhiteSpace(code)) continue;
                var disp = c.AsNullableString("Title")?.Trim();
                callerRows.Add((code, string.IsNullOrWhiteSpace(disp) ? code : disp, 0, null, null));
            }
        }

        // 2. 加载公开模型、线路与口袋组
        var logicalDocs = await logicalCol.Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var offeringDocs = await offeringsCol.Find(fb.And(
                fb.Eq("TenantId", tenantId),
                fb.Ne("Enabled", false),
                fb.Not(fb.Exists("SupersededByOfferingId"))))
            .ToListAsync(ct);

        var gwModels = await gwModelsCol.Find(fb.Eq("TenantId", tenantId))
            .Project(Builders<BsonDocument>.Projection.Include("PlatformId").Include("Enabled"))
            .ToListAsync(ct);
        var mapModels = isInternal
            ? await mapModelsCol.Find(fb.Empty)
                .Project(Builders<BsonDocument>.Projection.Include("PlatformId").Include("Enabled"))
                .ToListAsync(ct)
            : new List<BsonDocument>();
        var platformByModelId = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var m in mapModels.Concat(gwModels))
        {
            var mid = m.GetStringOrEmpty("_id");
            var pid = m.GetStringOrEmpty("PlatformId");
            if (mid.Length > 0 && pid.Length > 0) platformByModelId[mid] = pid;
        }

        var pocketDocs = await pocketsCol.Find(fb.And(fb.Eq("TenantId", tenantId), fb.Ne("Enabled", false))).ToListAsync(ct);
        var platformsWithBackupPocket = new HashSet<string>(StringComparer.Ordinal);
        foreach (var pg in pocketDocs)
        {
            var pid = pg.GetStringOrEmpty("PlatformId");
            if (pid.Length == 0) continue;
            if (!pg.TryGetValue("Pockets", out var pv) || !pv.IsBsonArray) continue;
            var configuredSlots = pv.AsBsonArray
                .Where(x => x.IsBsonDocument)
                .Select(x => x.AsBsonDocument)
                .Count(s => s.AsNullableBool("Enabled") != false
                            && !string.IsNullOrWhiteSpace(s.AsNullableString("ApiKeyEncrypted")));
            if (configuredSlots >= 2)
                platformsWithBackupPocket.Add(pid);
        }

        var drillDocs = await drillsCol.Find(fb.Eq("TenantId", tenantId))
            .Sort(Builders<BsonDocument>.Sort.Descending("RanAt"))
            .Limit(50)
            .ToListAsync(ct);
        var latestDrillByCaller = new Dictionary<string, BsonDocument>(StringComparer.OrdinalIgnoreCase);
        foreach (var dd in drillDocs)
        {
            var cc = dd.GetStringOrEmpty("CallerCode");
            if (cc.Length > 0 && !latestDrillByCaller.ContainsKey(cc))
                latestDrillByCaller[cc] = dd;
        }

        var offeringsByLogical = offeringDocs
            .GroupBy(o => o.GetStringOrEmpty("LogicalModelId"), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        var items = new List<FailoverReadinessItemDto>(callerRows.Count);
        foreach (var row in callerRows)
        {
            var logical = ResolveLogicalModelForCaller(logicalDocs, row.Code, row.HintLogicalId, row.HintPublicId);
            var lid = logical?.GetStringOrEmpty("_id");
            var lPublicId = logical?.AsNullableString("PublicId")?.Trim();
            var lName = logical?.AsNullableString("Name")?.Trim() ?? lPublicId;

            var routes = lid is not null && offeringsByLogical.TryGetValue(lid, out var list) ? list : new List<BsonDocument>();
            var distinctPlatforms = routes
                .Select(r =>
                {
                    var tid = r.GetStringOrEmpty("TargetId");
                    return platformByModelId.GetValueOrDefault(tid, string.Empty);
                })
                .Where(p => p.Length > 0)
                .Distinct(StringComparer.Ordinal)
                .ToList();

            var hasBackupRoute = routes.Count >= 2;
            var hasBackupKey = distinctPlatforms.Any(p => platformsWithBackupPocket.Contains(p))
                               || distinctPlatforms.Count >= 2;

            string status;
            string statusText;
            string actionLabel;
            string actionTo;

            if (logical is null || routes.Count == 0)
            {
                status = "unbound";
                statusText = "尚未绑定可用线路";
                actionLabel = "去绑定模型";
                actionTo = "/logical-models";
            }
            else if (hasBackupKey && hasBackupRoute)
            {
                status = "ready";
                statusText = "已就绪（有备用密钥和备用线路）";
                actionLabel = "测一下";
                actionTo = string.Empty;
            }
            else if (!hasBackupKey && !hasBackupRoute)
            {
                status = "missing_both";
                statusText = "缺备用密钥和备用线路（异常时会中断）";
                actionLabel = "去加备用密钥";
                actionTo = "/platforms";
            }
            else if (!hasBackupKey)
            {
                status = "missing_backup_key";
                statusText = "缺备用密钥（主账号用完会中断）";
                actionLabel = "去加备用密钥";
                actionTo = "/platforms";
            }
            else
            {
                status = "missing_backup_route";
                statusText = "缺备用线路（上游故障会中断）";
                actionLabel = "去加备用线路";
                actionTo = "/logical-models";
            }

            latestDrillByCaller.TryGetValue(row.Code, out var drillDoc);
            items.Add(new FailoverReadinessItemDto
            {
                CallerCode = row.Code,
                DisplayName = row.DisplayName,
                Calls7d = row.Calls,
                LogicalModelId = lid,
                LogicalModelPublicId = lPublicId,
                LogicalModelName = lName,
                HasBackupKey = hasBackupKey,
                HasBackupRoute = hasBackupRoute,
                Status = status,
                StatusText = statusText,
                ActionLabel = actionLabel,
                ActionTo = actionTo,
                LastDrillAt = drillDoc?.AsNullableUtcDateTime("RanAt").ToIso(),
                LastDrillOk = drillDoc?.AsNullableBool("AllPassed"),
            });
        }

        var readyCount = items.Count(i => i.Status == "ready");
        return new FailoverReadinessResponseDto
        {
            TotalChecked = items.Count,
            ReadyCount = readyCount,
            NeedsAttentionCount = items.Count - readyCount,
            Items = items,
        };
    }

    private static async Task<FailoverDrillResultDto> RunNonDestructiveDrillAsync(
        HttpContext http,
        string? requestedCallerCode,
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        IConfiguration config,
        string internalTenantId,
        UpstreamTestInvoker invoker,
        BarkAlertConsoleService barkService,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
        var readiness = await BuildReadinessAsync(http, gatewayDb, mapDb, internalTenantId, ct);

        var target = !string.IsNullOrWhiteSpace(requestedCallerCode)
            ? readiness.Items.FirstOrDefault(i => string.Equals(i.CallerCode, requestedCallerCode.Trim(), StringComparison.OrdinalIgnoreCase))
            : readiness.Items.FirstOrDefault();

        var callerCode = target?.CallerCode ?? (requestedCallerCode?.Trim() ?? "global");
        var displayName = target?.DisplayName ?? (string.IsNullOrWhiteSpace(requestedCallerCode) ? "默认主力业务" : requestedCallerCode.Trim());

        var fb = Builders<BsonDocument>.Filter;
        var gwPlatforms = await gatewayDb.GetCollection<BsonDocument>("llmgw_platforms").Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var mapPlatforms = isInternal
            ? await mapDb.GetCollection<BsonDocument>("llmplatforms").Find(fb.Empty).ToListAsync(ct)
            : new List<BsonDocument>();
        var platformById = new Dictionary<string, BsonDocument>(StringComparer.Ordinal);
        foreach (var p in mapPlatforms.Concat(gwPlatforms))
        {
            var pid = p.GetStringOrEmpty("_id");
            if (pid.Length > 0) platformById[pid] = p;
        }

        var gwModels = await gatewayDb.GetCollection<BsonDocument>("llmgw_models").Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var mapModels = isInternal
            ? await mapDb.GetCollection<BsonDocument>("llmmodels").Find(fb.Empty).ToListAsync(ct)
            : new List<BsonDocument>();
        var modelById = new Dictionary<string, BsonDocument>(StringComparer.Ordinal);
        foreach (var m in mapModels.Concat(gwModels))
        {
            var mid = m.GetStringOrEmpty("_id");
            if (mid.Length > 0) modelById[mid] = m;
        }

        var routes = new List<BsonDocument>();
        if (!string.IsNullOrWhiteSpace(target?.LogicalModelId))
        {
            routes = await gatewayDb.GetCollection<BsonDocument>("llmgw_model_offerings")
                .Find(fb.And(
                    fb.Eq("TenantId", tenantId),
                    fb.Eq("LogicalModelId", target.LogicalModelId),
                    fb.Ne("Enabled", false),
                    fb.Not(fb.Exists("SupersededByOfferingId"))))
                .Sort(Builders<BsonDocument>.Sort.Ascending("Priority"))
                .ToListAsync(ct);
        }

        var pocketDocs = await gatewayDb.GetCollection<BsonDocument>(PocketSchedulePolicy.CollectionName)
            .Find(fb.And(fb.Eq("TenantId", tenantId), fb.Ne("Enabled", false)))
            .ToListAsync(ct);

        var correlationId = "drill-" + Guid.NewGuid().ToString("N")[..16];
        var steps = new List<FailoverDrillStepDto>(3);

        // Step 1: 备用密钥可用（只读鉴权探活，绝不修改任何口袋槽位状态）
        steps.Add(await ProbeBackupKeyStepAsync(tenantId, correlationId, routes, modelById, platformById, pocketDocs, config, invoker, ct));

        // Step 2: 备用线路可用（只读连通探活，绝不修改任何线路权重）
        steps.Add(await ProbeBackupRouteStepAsync(tenantId, correlationId, routes, modelById, platformById, config, invoker, ct));

        // Step 3: 手机提醒能收到（发出带 [测试] 前缀的 Bark 演练推送）
        var barkRes = await barkService.SendDrillTestPushAsync(tenantId, displayName, ct);
        steps.Add(new FailoverDrillStepDto
        {
            Key = "bark_alert",
            Title = "手机提醒能收到",
            Detail = barkRes.Detail,
            Ok = barkRes.Ok,
            Skipped = barkRes.NotConfigured,
            ElapsedMs = barkRes.ElapsedMs,
            ResultText = barkRes.Ok ? "已送达" : barkRes.NotConfigured ? "未开启" : "未送达",
            FixTo = barkRes.Ok ? null : "/gateway-settings#bark-alerts",
        });

        var now = DateTime.UtcNow;
        var allPassed = steps.All(s => s.Ok);
        var passedCount = steps.Count(s => s.Ok);
        var summary = allPassed
            ? "3 项备用检查全部通过，未改动任何线上配置。"
            : $"通过 {passedCount}/3 项，建议按下方提示补齐未通过项（本次测试未改动任何线上配置）。";

        var drillsCol = gatewayDb.GetCollection<BsonDocument>(DrillsCollectionName);
        await drillsCol.InsertOneAsync(new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "TenantId", tenantId },
            { "CallerCode", callerCode },
            { "DisplayName", displayName },
            { "Actor", access.Username },
            { "AllPassed", allPassed },
            { "PassedCount", passedCount },
            { "Summary", summary },
            { "RanAt", now },
        }, cancellationToken: ct);

        return new FailoverDrillResultDto
        {
            CallerCode = callerCode,
            DisplayName = displayName,
            AllPassed = allPassed,
            Summary = summary,
            RanAt = ((DateTime?)now).ToIso() ?? string.Empty,
            Steps = steps,
        };
    }

    private static async Task<FailoverDrillStepDto> ProbeBackupKeyStepAsync(
        string tenantId,
        string correlationId,
        List<BsonDocument> routes,
        Dictionary<string, BsonDocument> modelById,
        Dictionary<string, BsonDocument> platformById,
        List<BsonDocument> pocketDocs,
        IConfiguration config,
        UpstreamTestInvoker invoker,
        CancellationToken ct)
    {
        // 找到主力路由对应的上游，并查找其 2 号/3 号备用口袋（绝不改动槽位状态）
        string? primaryPlatformId = null;
        foreach (var r in routes)
        {
            var tid = r.GetStringOrEmpty("TargetId");
            if (modelById.TryGetValue(tid, out var mDoc))
            {
                primaryPlatformId = mDoc.GetStringOrEmpty("PlatformId");
                if (primaryPlatformId.Length > 0) break;
            }
        }

        BsonDocument? targetPlatform = null;
        string? backupEncKey = null;
        string? backupLabel = null;

        if (!string.IsNullOrWhiteSpace(primaryPlatformId))
        {
            foreach (var pg in pocketDocs.Where(d => d.GetStringOrEmpty("PlatformId") == primaryPlatformId))
            {
                if (!pg.TryGetValue("Pockets", out var pv) || !pv.IsBsonArray) continue;
                var backupSlot = pv.AsBsonArray
                    .Where(x => x.IsBsonDocument)
                    .Select(x => x.AsBsonDocument)
                    .OrderBy(s => s.AsNullableInt("Slot") ?? 99)
                    .FirstOrDefault(s => (s.AsNullableInt("Slot") ?? 1) >= 2
                                         && s.AsNullableBool("Enabled") != false
                                         && !string.IsNullOrWhiteSpace(s.AsNullableString("ApiKeyEncrypted")));
                if (backupSlot is not null)
                {
                    platformById.TryGetValue(primaryPlatformId, out targetPlatform);
                    backupEncKey = backupSlot.AsNullableString("ApiKeyEncrypted");
                    var slotNo = backupSlot.AsNullableInt("Slot") ?? 2;
                    var pName = targetPlatform?.AsNullableString("Name") ?? "主力上游";
                    backupLabel = $"{pName} 第 {slotNo} 号备用密钥";
                    break;
                }
            }
        }

        // 若无同上游多口袋，则检查是否有第二家上游的独立密钥
        if (backupEncKey is null && routes.Count >= 2)
        {
            foreach (var r in routes.Skip(1))
            {
                var tid = r.GetStringOrEmpty("TargetId");
                if (!modelById.TryGetValue(tid, out var mDoc)) continue;
                var pid = mDoc.GetStringOrEmpty("PlatformId");
                if (pid.Length == 0 || pid == primaryPlatformId) continue;
                if (!platformById.TryGetValue(pid, out var pDoc)) continue;
                var enc = mDoc.AsNullableString("ApiKeyEncrypted") ?? pDoc.AsNullableString("ApiKeyEncrypted");
                if (!string.IsNullOrWhiteSpace(enc))
                {
                    targetPlatform = pDoc;
                    backupEncKey = enc;
                    backupLabel = $"备用上游「{pDoc.AsNullableString("Name") ?? pid}」密钥";
                    break;
                }
            }
        }

        if (targetPlatform is null || string.IsNullOrWhiteSpace(backupEncKey))
        {
            return new FailoverDrillStepDto
            {
                Key = "backup_key",
                Title = "备用密钥可用",
                Detail = "当前业务还没有配置备用密钥，主账号余额用完时会中断。点「去上游加备用密钥」1 分钟即可补上。",
                Ok = false,
                Skipped = true,
                ResultText = "未配置",
                FixTo = "/platforms",
            };
        }

        var dec = GwApiKeyCrypto.Decrypt(backupEncKey, config);
        if (!dec.Success || string.IsNullOrWhiteSpace(dec.PlainText))
        {
            return new FailoverDrillStepDto
            {
                Key = "backup_key",
                Title = "备用密钥可用",
                Detail = $"{backupLabel} 密文无法解开，请去上游页面重新粘贴保存。",
                Ok = false,
                ResultText = "不可读",
                FixTo = "/platforms",
            };
        }

        var baseUrl = targetPlatform.AsNullableString("ApiUrl")?.Trim() ?? string.Empty;
        var pType = targetPlatform.AsNullableString("PlatformType")?.Trim() ?? "openai";
        var pName2 = targetPlatform.AsNullableString("Name")?.Trim() ?? "备用上游";
        var outcome = await invoker.VerifyAuthAndModelsAsync(
            tenantId, correlationId, "platform", targetPlatform.GetStringOrEmpty("_id"),
            pName2, pType, baseUrl, dec.PlainText, targetPlatform, null, null, 8, ct);

        return new FailoverDrillStepDto
        {
            Key = "backup_key",
            Title = "备用密钥可用",
            Detail = outcome.AuthPassed
                ? $"{backupLabel} 校验通过，主账号用完时可自动顶上。"
                : $"{backupLabel} 校验未通过：{outcome.ShortText}（{outcome.Reason}）",
            Ok = outcome.AuthPassed,
            ElapsedMs = outcome.ElapsedMs,
            ResultText = outcome.AuthPassed ? $"{outcome.ElapsedMs}ms" : "未通过",
            FixTo = outcome.AuthPassed ? null : "/platforms",
        };
    }

    private static async Task<FailoverDrillStepDto> ProbeBackupRouteStepAsync(
        string tenantId,
        string correlationId,
        List<BsonDocument> routes,
        Dictionary<string, BsonDocument> modelById,
        Dictionary<string, BsonDocument> platformById,
        IConfiguration config,
        UpstreamTestInvoker invoker,
        CancellationToken ct)
    {
        if (routes.Count < 2)
        {
            return new FailoverDrillStepDto
            {
                Key = "backup_route",
                Title = "备用线路可用",
                Detail = "当前模型池只有 1 条线路，这家上游故障时无法自动切换。去公开模型加 1 条备用线路即可。",
                Ok = false,
                Skipped = true,
                ResultText = "未配置",
                FixTo = "/logical-models",
            };
        }

        // 优先挑选权重为 0 的兜底线路，否则挑第 2 条线路
        var standbyRoute = routes.FirstOrDefault(r => (r.AsNullableInt("Weight") ?? 100) == 0) ?? routes[1];
        var tid = standbyRoute.GetStringOrEmpty("TargetId");
        if (!modelById.TryGetValue(tid, out var mDoc))
        {
            return new FailoverDrillStepDto
            {
                Key = "backup_route",
                Title = "备用线路可用",
                Detail = "备用线路指向的模型记录已不存在，请到公开模型重新绑定。",
                Ok = false,
                ResultText = "配置缺失",
                FixTo = "/logical-models",
            };
        }

        var pid = mDoc.GetStringOrEmpty("PlatformId");
        if (!platformById.TryGetValue(pid, out var pDoc))
        {
            return new FailoverDrillStepDto
            {
                Key = "backup_route",
                Title = "备用线路可用",
                Detail = "备用线路所属上游不存在或已停用，请到公开模型核对。",
                Ok = false,
                ResultText = "配置缺失",
                FixTo = "/logical-models",
            };
        }

        var enc = mDoc.AsNullableString("ApiKeyEncrypted") ?? pDoc.AsNullableString("ApiKeyEncrypted");
        var dec = GwApiKeyCrypto.Decrypt(enc ?? string.Empty, config);
        if (!dec.Success || string.IsNullOrWhiteSpace(dec.PlainText))
        {
            return new FailoverDrillStepDto
            {
                Key = "backup_route",
                Title = "备用线路可用",
                Detail = $"备用线路「{mDoc.AsNullableString("Name") ?? tid}」缺少可用密钥，请先补齐密钥。",
                Ok = false,
                ResultText = "缺密钥",
                FixTo = "/platforms",
            };
        }

        var baseUrl = pDoc.AsNullableString("ApiUrl")?.Trim() ?? string.Empty;
        var pType = pDoc.AsNullableString("PlatformType")?.Trim() ?? "openai";
        var modelLabel = mDoc.AsNullableString("Name")?.Trim() ?? mDoc.AsNullableString("ModelName")?.Trim() ?? tid;
        var outcome = await invoker.VerifyAuthAndModelsAsync(
            tenantId, correlationId, "model", tid,
            modelLabel, pType, baseUrl, dec.PlainText, pDoc, null, mDoc.AsNullableString("ModelName"), 8, ct);

        return new FailoverDrillStepDto
        {
            Key = "backup_route",
            Title = "备用线路可用",
            Detail = outcome.AuthPassed
                ? $"备用线路「{modelLabel}」连通正常，主力故障时可自动接管。"
                : $"备用线路「{modelLabel}」测试未通过：{outcome.ShortText}",
            Ok = outcome.AuthPassed,
            ElapsedMs = outcome.ElapsedMs,
            ResultText = outcome.AuthPassed ? $"{outcome.ElapsedMs}ms" : "未通过",
            FixTo = outcome.AuthPassed ? null : "/logical-models",
        };
    }

    private static BsonDocument? ResolveLogicalModelForCaller(
        List<BsonDocument> logicalDocs,
        string callerCode,
        string? hintLogicalId,
        string? hintPublicId)
    {
        if (!string.IsNullOrWhiteSpace(hintLogicalId))
        {
            var byId = logicalDocs.FirstOrDefault(l => l.GetStringOrEmpty("_id") == hintLogicalId);
            if (byId is not null) return byId;
        }
        if (!string.IsNullOrWhiteSpace(hintPublicId))
        {
            var byPub = logicalDocs.FirstOrDefault(l =>
                string.Equals(l.AsNullableString("PublicId"), hintPublicId, StringComparison.OrdinalIgnoreCase));
            if (byPub is not null) return byPub;
        }
        // 查找 DefaultForAppCallerCodes 中包含该 callerCode 的逻辑模型
        foreach (var l in logicalDocs)
        {
            if (l.TryGetValue("DefaultForAppCallerCodes", out var arr) && arr.IsBsonArray)
            {
                if (arr.AsBsonArray.Any(x => x.IsString && string.Equals(x.AsString.Trim(), callerCode, StringComparison.OrdinalIgnoreCase)))
                    return l;
            }
        }
        // 兜底：若 callerCode 含 ::chat / ::vision / ::generation，回退到对应类型默认模型
        var reqType = callerCode.Contains("::", StringComparison.Ordinal)
            ? callerCode[(callerCode.LastIndexOf("::", StringComparison.Ordinal) + 2)..].Trim().ToLowerInvariant()
            : "chat";
        return logicalDocs.FirstOrDefault(l =>
            l.AsNullableBool("IsDefaultForType") == true
            && string.Equals(l.AsNullableString("ModelType"), reqType, StringComparison.OrdinalIgnoreCase));
    }

    private static async Task<UnpricedModelsResponseDto> BuildUnpricedModelsAsync(
        HttpContext http,
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string internalTenantId,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
        var nowUtc = DateTime.UtcNow;
        var from30d = nowUtc.AddDays(-30);

        var logsCol = gatewayDb.GetCollection<BsonDocument>("llmrequestlogs");
        var fb = Builders<BsonDocument>.Filter;
        var filter = TenantAccess.FilterTeamScope(http, fb.And(
            fb.Gte("StartedAt", from30d),
            fb.Lt("StartedAt", nowUtc),
            fb.Eq("Status", "succeeded"),
            fb.Not(LogTraceQuery.LegacySummary),
            fb.Ne("IsHealthProbe", true),
            fb.Nin("RequestPurpose", OverviewConsolePolicy.ExcludedRequestPurposes)));

        var grouped = await logsCol.Aggregate()
            .Match(filter)
            .AppendStage<BsonDocument>(LogTaskQuery.SummaryPreProjectStage)
            .WithAmounts()
            .AppendStage<BsonDocument>(GatewaySpend.ForUsdSummary())
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument { { "Model", "$Model" }, { "CostStatus", "$CostStatus" } } },
                { "Calls", new BsonDocument("$sum", 1) },
                { "PlatformId", new BsonDocument("$first", "$PlatformId") },
                { "PlatformName", new BsonDocument("$first", "$PlatformName") },
            })
            .ToListAsync(ct);

        long totalReq = 0;
        long pricedReq = 0;
        long unpricedReq = 0;
        var unpricedByModel = new Dictionary<string, (long Calls, string? PlatformId, string? PlatformName)>(StringComparer.OrdinalIgnoreCase);

        foreach (var g in grouped)
        {
            var idDoc = g["_id"].AsBsonDocument;
            var modelName = idDoc.AsNullableString("Model")?.Trim() ?? string.Empty;
            var costStatus = idDoc.AsNullableString("CostStatus")?.Trim() ?? "unpriced";
            var calls = g.AsNullableLong("Calls") ?? 0;
            totalReq += calls;

            if (costStatus == OverviewConsolePolicy.CostStatusPriced)
            {
                pricedReq += calls;
            }
            else if (costStatus is OverviewConsolePolicy.CostStatusUnpriced or OverviewConsolePolicy.CostStatusStaleCurrency)
            {
                unpricedReq += calls;
                if (modelName.Length > 0)
                {
                    if (unpricedByModel.TryGetValue(modelName, out var cur))
                        unpricedByModel[modelName] = (cur.Calls + calls, cur.PlatformId, cur.PlatformName);
                    else
                        unpricedByModel[modelName] = (calls, g.AsNullableString("PlatformId"), g.AsNullableString("PlatformName"));
                }
            }
        }

        // 加载模型与平台映射
        var gwModels = await gatewayDb.GetCollection<BsonDocument>("llmgw_models").Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var mapModels = isInternal
            ? await mapDb.GetCollection<BsonDocument>("llmmodels").Find(fb.Empty).ToListAsync(ct)
            : new List<BsonDocument>();
        var gwIds = gwModels.Select(d => d.GetStringOrEmpty("_id")).ToHashSet(StringComparer.Ordinal);
        var allModels = gwModels.Concat(mapModels.Where(d => !gwIds.Contains(d.GetStringOrEmpty("_id")))).ToList();

        var gwPlatforms = await gatewayDb.GetCollection<BsonDocument>("llmgw_platforms").Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var mapPlatforms = isInternal
            ? await mapDb.GetCollection<BsonDocument>("llmplatforms").Find(fb.Empty).ToListAsync(ct)
            : new List<BsonDocument>();
        var platformNames = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var p in mapPlatforms.Concat(gwPlatforms))
        {
            var pid = p.GetStringOrEmpty("_id");
            var pname = p.AsNullableString("Name")?.Trim();
            if (pid.Length > 0 && !string.IsNullOrWhiteSpace(pname)) platformNames[pid] = pname;
        }

        var items = new List<UnpricedModelCandidateDto>();
        // 1) 优先列出近 30 天有真实未计价调用的模型（按调用量降序）
        var matchedModelIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (modelName, info) in unpricedByModel.OrderByDescending(kv => kv.Value.Calls).Take(12))
        {
            var doc = allModels.FirstOrDefault(m =>
                string.Equals(m.AsNullableString("ModelName")?.Trim(), modelName, StringComparison.OrdinalIgnoreCase)
                || string.Equals(m.AsNullableString("Name")?.Trim(), modelName, StringComparison.OrdinalIgnoreCase));
            var mid = doc?.GetStringOrEmpty("_id");
            if (!string.IsNullOrWhiteSpace(mid)) matchedModelIds.Add(mid);
            var pid = doc?.AsNullableString("PlatformId")?.Trim() ?? info.PlatformId;
            var pName = (!string.IsNullOrWhiteSpace(pid) ? platformNames.GetValueOrDefault(pid) : null) ?? info.PlatformName;
            var refPrice = ReferencePricingCatalog.TryMatch(modelName);
            items.Add(new UnpricedModelCandidateDto
            {
                ModelId = mid,
                ModelName = modelName,
                DisplayName = doc?.AsNullableString("Name")?.Trim() ?? modelName,
                PlatformId = pid,
                PlatformName = pName,
                Calls30d = info.Calls,
                SuggestedInputPricePerMillion = refPrice?.InputPricePerMillion,
                SuggestedOutputPricePerMillion = refPrice?.OutputPricePerMillion,
                ReferenceSource = refPrice?.SourceLabel,
                CanApplyDirectly = !string.IsNullOrWhiteSpace(mid),
            });
        }

        // 2) 若活跃未计价列表不足 6 条，补充已启用但尚未配置单价的模型，方便新租户提前补价
        if (items.Count < 6)
        {
            foreach (var m in allModels)
            {
                if (items.Count >= 12) break;
                var mid = m.GetStringOrEmpty("_id");
                if (mid.Length == 0 || matchedModelIds.Contains(mid)) continue;
                if (m.AsNullableBool("Enabled") == false) continue;
                var inP = m.AsNullableDecimal("InputPricePerMillion");
                var outP = m.AsNullableDecimal("OutputPricePerMillion");
                var callP = m.AsNullableDecimal("PricePerCall");
                var cur = PricingPolicy.NormalizeCurrency(m.AsNullableString("PriceCurrency"));
                if (PricingPolicy.IsBillable(inP, outP, callP, cur)) continue;

                var mName = m.AsNullableString("ModelName")?.Trim() ?? m.AsNullableString("Name")?.Trim() ?? mid;
                var pid = m.AsNullableString("PlatformId")?.Trim();
                var refPrice = ReferencePricingCatalog.TryMatch(mName);
                items.Add(new UnpricedModelCandidateDto
                {
                    ModelId = mid,
                    ModelName = mName,
                    DisplayName = m.AsNullableString("Name")?.Trim() ?? mName,
                    PlatformId = pid,
                    PlatformName = !string.IsNullOrWhiteSpace(pid) ? platformNames.GetValueOrDefault(pid) : null,
                    Calls30d = 0,
                    SuggestedInputPricePerMillion = refPrice?.InputPricePerMillion,
                    SuggestedOutputPricePerMillion = refPrice?.OutputPricePerMillion,
                    ReferenceSource = refPrice?.SourceLabel,
                    CanApplyDirectly = true,
                });
            }
        }

        var coverage = totalReq <= 0
            ? (items.Count == 0 ? 100.0 : 0.0)
            : Math.Round(pricedReq * 100.0 / totalReq, 1, MidpointRounding.AwayFromZero);

        return new UnpricedModelsResponseDto
        {
            TotalRequests30d = totalReq,
            PricedRequests30d = pricedReq,
            UnpricedRequests30d = unpricedReq,
            CoveragePercent = coverage,
            Items = items,
        };
    }

    private static async Task<ApplyReferencePricesResultDto> ApplyReferencePricesAsync(
        HttpContext http,
        List<ApplyReferencePriceItemDto> items,
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string internalTenantId,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);

        var gwModelsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_models");
        var mapModelsCol = mapDb.GetCollection<BsonDocument>("llmmodels");
        var auditsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits");
        var fb = Builders<BsonDocument>.Filter;
        var now = DateTime.UtcNow;

        var updated = 0;
        var skipped = 0;

        foreach (var item in items)
        {
            if (item.InputPricePerMillion < 0 || item.OutputPricePerMillion < 0
                || item.InputPricePerMillion > 100_000m || item.OutputPricePerMillion > 100_000m)
            {
                skipped++;
                continue;
            }

            var modelId = item.ModelId?.Trim();
            BsonDocument? targetDoc = null;
            if (!string.IsNullOrWhiteSpace(modelId))
            {
                targetDoc = await gwModelsCol.Find(fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", modelId)))
                    .FirstOrDefaultAsync(ct);
            }
            else if (!string.IsNullOrWhiteSpace(item.ModelName))
            {
                targetDoc = await gwModelsCol.Find(fb.And(
                        fb.Eq("TenantId", tenantId),
                        fb.Eq("ModelName", item.ModelName.Trim())))
                    .FirstOrDefaultAsync(ct);
            }

            if (targetDoc is not null)
            {
                var upd = Builders<BsonDocument>.Update
                    .Set("InputPricePerMillion", new BsonDecimal128(item.InputPricePerMillion))
                    .Set("OutputPricePerMillion", new BsonDecimal128(item.OutputPricePerMillion))
                    .Set("PriceCurrency", "USD")
                    .Set("PriceSource", "reference_quick_fill")
                    .Set("PriceObservedAt", now)
                    .Set("UpdatedAt", now);
                await gwModelsCol.UpdateOneAsync(
                    fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", targetDoc.GetStringOrEmpty("_id"))),
                    upd,
                    cancellationToken: ct);
                updated++;
            }
            else if (isInternal && !string.IsNullOrWhiteSpace(modelId))
            {
                // 内部租户若模型仍在 MAP 遗留表，安全复制到 llmgw_models 并写入单价（不修改 MAP 遗留表）
                var mapDoc = await mapModelsCol.Find(fb.Eq("_id", modelId)).FirstOrDefaultAsync(ct);
                if (mapDoc is not null)
                {
                    var cloned = (BsonDocument)mapDoc.DeepClone();
                    cloned["TenantId"] = tenantId;
                    cloned["InputPricePerMillion"] = new BsonDecimal128(item.InputPricePerMillion);
                    cloned["OutputPricePerMillion"] = new BsonDecimal128(item.OutputPricePerMillion);
                    cloned["PriceCurrency"] = "USD";
                    cloned["PriceSource"] = "reference_quick_fill";
                    cloned["PriceObservedAt"] = now;
                    cloned["UpdatedAt"] = now;
                    await gwModelsCol.ReplaceOneAsync(
                        fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", modelId)),
                        cloned,
                        new ReplaceOptions { IsUpsert = true },
                        ct);
                    updated++;
                }
                else
                {
                    skipped++;
                }
            }
            else
            {
                skipped++;
            }
        }

        await auditsCol.InsertOneAsync(new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "TenantId", tenantId },
            { "Actor", access.Username },
            { "Action", "pricing.quick_fill" },
            { "TargetType", "llmgw_models" },
            { "TargetId", tenantId },
            { "TargetName", "一键参考单价补齐" },
            { "Success", updated > 0 },
            { "Changes", new BsonDocument { { "updatedCount", updated }, { "skippedCount", skipped } } },
            { "CreatedAt", now },
        }, cancellationToken: ct);

        return new ApplyReferencePricesResultDto
        {
            UpdatedCount = updated,
            SkippedCount = skipped,
            Message = updated > 0
                ? $"已为 {updated} 个模型补齐美元单价，后续调用将自动按此估算费用。"
                : "未找到可直接写入的模型记录，请先在「上游」中核对模型归属。",
        };
    }
}
