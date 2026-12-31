using System.Globalization;
using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;

namespace PrdAgent.LlmGw.Audits;

public sealed class AuditChainIndexItemDto
{
    public string Id { get; set; } = string.Empty;
    public string ChainStatus { get; set; } = "legacy";
    public string? ChainVersion { get; set; }
    public long? ChainSequence { get; set; }
    public string? PrevEntryHash { get; set; }
    public string? PayloadDigest { get; set; }
    public string? EntryHash { get; set; }
    public string? ChainOccurredAt { get; set; }
    public bool? Verified { get; set; }
    public string? VerificationNote { get; set; }
}

public sealed class AuditActorOptionDto
{
    public string Actor { get; set; } = string.Empty;
    public string? DisplayName { get; set; }
    public string? Role { get; set; }
    public string? LastActiveAt { get; set; }
    public List<string> Sources { get; set; } = new();
}

public sealed class UserTimelineItemDto
{
    public string Id { get; set; } = string.Empty;
    /// <summary>auth | config | key | mcp | traffic</summary>
    public string Category { get; set; } = "config";
    public string Source { get; set; } = "operation_audit";
    public string Timestamp { get; set; } = string.Empty;
    public string Title { get; set; } = string.Empty;
    public string? Action { get; set; }
    public string? TargetType { get; set; }
    public string? TargetId { get; set; }
    public string? TargetName { get; set; }
    public bool Success { get; set; }
    public string? Reason { get; set; }
    public string? RemoteIp { get; set; }
    public string? UserAgent { get; set; }
    public string ChangesJson { get; set; } = "{}";
    // 哈希链查验信息（仅 operation_audit 存在）
    public string? ChainStatus { get; set; }
    public string? ChainVersion { get; set; }
    public long? ChainSequence { get; set; }
    public string? PrevEntryHash { get; set; }
    public string? PayloadDigest { get; set; }
    public string? EntryHash { get; set; }
    public bool? ChainVerified { get; set; }
    // 流量汇总字段（仅 traffic 聚合桶存在）
    public long? RequestCount { get; set; }
    public long? FailedCount { get; set; }
    public long? TotalTokens { get; set; }
    public decimal? EstimatedCostUsd { get; set; }
    public decimal? EstimatedCostCny { get; set; }
    public string? RepresentativeRequestId { get; set; }
    public string? AppCallerCode { get; set; }
    public string? Model { get; set; }
    public string? PlatformName { get; set; }
}

public sealed class UserTimelineSummaryDto
{
    public int TotalEvents { get; set; }
    public int AuthCount { get; set; }
    public int ConfigCount { get; set; }
    public int KeyCount { get; set; }
    public int McpCount { get; set; }
    public int TrafficBuckets { get; set; }
    public long TrafficRequests { get; set; }
    public long TrafficFailed { get; set; }
    public decimal TrafficCostUsd { get; set; }
    public decimal TrafficCostCny { get; set; }
}

public sealed class UserTimelineResponseDto
{
    public string Actor { get; set; } = string.Empty;
    public string From { get; set; } = string.Empty;
    public string To { get; set; } = string.Empty;
    public string Category { get; set; } = "all";
    public UserTimelineSummaryDto Summary { get; set; } = new();
    public List<UserTimelineItemDto> Items { get; set; } = new();
}

/// <summary>
/// 不可篡改哈希链校验与全链路用户轨迹端点。
/// </summary>
public static class TamperEvidentAuditEndpoints
{
    private static readonly HashSet<string> AllowedCategories = new(StringComparer.OrdinalIgnoreCase)
    {
        "all", "auth", "config", "key", "mcp", "traffic",
    };

    public static void MapTamperEvidentAuditEndpoints(
        this WebApplication app,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        JsonSerializerOptions jsonOptions,
        string internalTenantId)
    {
        _ = mapDatabase;
        _ = internalTenantId;

        app.MapGet("/gw/audits/integrity", async (HttpContext http, int? limit) =>
        {
            var access = TenantAccess.GetRequired(http);
            var result = await BuildIntegrityAsync(
                gatewayDatabase, access.TenantId, Math.Clamp(limit ?? 500, 1, 5000), http.RequestAborted);
            return Results.Json(ApiEnvelope<AuditChainIntegrityResult>.Ok(result), jsonOptions);
        }).RequireAuthorization("AuditRead");

        app.MapGet("/gw/audits/chain-index", async (HttpContext http, string? ids) =>
        {
            var access = TenantAccess.GetRequired(http);
            var idList = (ids ?? string.Empty)
                .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                .Distinct(StringComparer.Ordinal)
                .Take(200)
                .ToList();

            if (idList.Count == 0)
            {
                return Results.Json(
                    ApiEnvelope<List<AuditChainIndexItemDto>>.Ok(new List<AuditChainIndexItemDto>()),
                    jsonOptions);
            }

            var audits = gatewayDatabase.GetCollection<BsonDocument>("llmgw_operation_audits");
            var fb = Builders<BsonDocument>.Filter;
            var docs = await audits
                .Find(fb.And(fb.Eq("TenantId", access.TenantId), fb.In("_id", idList)))
                .ToListAsync(http.RequestAborted);

            var items = docs.Select(doc => MapChainIndexItem(doc, access.TenantId)).ToList();
            return Results.Json(ApiEnvelope<List<AuditChainIndexItemDto>>.Ok(items), jsonOptions);
        }).RequireAuthorization("AuditRead");

        app.MapGet("/gw/audits/actors", async (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            var actors = await BuildActorsAsync(gatewayDatabase, access.TenantId, http.RequestAborted);
            return Results.Json(ApiEnvelope<List<AuditActorOptionDto>>.Ok(actors), jsonOptions);
        }).RequireAuthorization("AuditRead");

        app.MapGet("/gw/audits/user-timeline", async (
            HttpContext http,
            string? actor,
            string? from,
            string? to,
            string? category) =>
        {
            var access = TenantAccess.GetRequired(http);
            var targetActor = string.IsNullOrWhiteSpace(actor) ? access.Username : actor.Trim();
            var normCategory = string.IsNullOrWhiteSpace(category) ? "all" : category.Trim().ToLowerInvariant();
            if (!AllowedCategories.Contains(normCategory))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_CATEGORY", "category 仅支持 all、auth、config、key、mcp、traffic"),
                    jsonOptions,
                    statusCode: 400);
            }

            var nowUtc = DateTime.UtcNow;
            var toUtc = TryParseUtc(to) ?? nowUtc;
            var fromUtc = TryParseUtc(from) ?? toUtc.AddDays(-7);
            if (fromUtc >= toUtc) fromUtc = toUtc.AddDays(-1);
            if ((toUtc - fromUtc).TotalDays > 90) fromUtc = toUtc.AddDays(-90);

            var result = await BuildUserTimelineAsync(
                gatewayDatabase, access.TenantId, targetActor, fromUtc, toUtc, normCategory, http.RequestAborted);
            return Results.Json(ApiEnvelope<UserTimelineResponseDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("AuditRead");
    }

    public static async Task<AuditChainIntegrityResult> BuildIntegrityAsync(
        IMongoDatabase gatewayDatabase,
        string tenantId,
        int limit,
        CancellationToken ct)
    {
        var audits = gatewayDatabase.GetCollection<BsonDocument>("llmgw_operation_audits");
        var fb = Builders<BsonDocument>.Filter;
        var tenantFilter = fb.Eq("TenantId", tenantId);
        var chainedFilter = fb.And(
            tenantFilter,
            fb.Or(
                fb.And(fb.Exists(AuditHashChain.FieldSequence, true), fb.Ne(AuditHashChain.FieldSequence, BsonNull.Value)),
                fb.And(fb.Exists(AuditHashChain.FieldEntryHash, true), fb.Ne(AuditHashChain.FieldEntryHash, BsonNull.Value))));
        var pendingFilter = fb.And(
            tenantFilter,
            fb.Eq("State", "pending"),
            fb.Or(fb.Exists(AuditHashChain.FieldEntryHash, false), fb.Eq(AuditHashChain.FieldEntryHash, BsonNull.Value)));
        var legacyFilter = fb.And(
            tenantFilter,
            fb.Ne("State", "pending"),
            fb.Or(fb.Exists(AuditHashChain.FieldSequence, false), fb.Eq(AuditHashChain.FieldSequence, BsonNull.Value)),
            fb.Or(fb.Exists(AuditHashChain.FieldEntryHash, false), fb.Eq(AuditHashChain.FieldEntryHash, BsonNull.Value)));

        var chainedCountTask = audits.CountDocumentsAsync(chainedFilter, cancellationToken: ct);
        var pendingCountTask = audits.CountDocumentsAsync(pendingFilter, cancellationToken: ct);
        var legacyCountTask = audits.CountDocumentsAsync(legacyFilter, cancellationToken: ct);
        var tailDocsTask = audits.Find(chainedFilter)
            .Sort(Builders<BsonDocument>.Sort.Descending(AuditHashChain.FieldSequence))
            .Limit(Math.Clamp(limit, 1, 5000))
            .ToListAsync(ct);

        await Task.WhenAll(chainedCountTask, pendingCountTask, legacyCountTask, tailDocsTask);

        var tailDocs = await tailDocsTask;
        long anchorSeq = 0;
        string? anchorHash = null;

        if (tailDocs.Count > 0)
        {
            var minSeq = tailDocs.Min(d => AuditHashChain.ReadLong(d, AuditHashChain.FieldSequence));
            if (minSeq > 1)
            {
                var anchorDoc = await audits
                    .Find(fb.And(tenantFilter, fb.Eq(AuditHashChain.FieldSequence, minSeq - 1)))
                    .Project(Builders<BsonDocument>.Projection.Include(AuditHashChain.FieldSequence).Include(AuditHashChain.FieldEntryHash))
                    .FirstOrDefaultAsync(ct);
                if (anchorDoc is not null)
                {
                    anchorSeq = AuditHashChain.ReadLong(anchorDoc, AuditHashChain.FieldSequence);
                    anchorHash = anchorDoc.AsNullableString(AuditHashChain.FieldEntryHash);
                }
            }
        }

        return AuditHashChain.VerifyChain(
            tailDocs,
            expectedTenantId: tenantId,
            totalChainedInTenant: await chainedCountTask,
            totalLegacyInTenant: await legacyCountTask,
            totalPendingInTenant: await pendingCountTask,
            anchorSequence: anchorSeq,
            anchorHash: anchorHash);
    }

    public static async Task<List<AuditActorOptionDto>> BuildActorsAsync(
        IMongoDatabase gatewayDatabase,
        string tenantId,
        CancellationToken ct)
    {
        var map = new Dictionary<string, AuditActorOptionDto>(StringComparer.OrdinalIgnoreCase);

        void Touch(string? rawActor, string source, DateTime? atUtc, string? displayName = null, string? role = null)
        {
            var actor = rawActor?.Trim();
            if (string.IsNullOrWhiteSpace(actor)) return;
            if (!map.TryGetValue(actor, out var item))
            {
                item = new AuditActorOptionDto
                {
                    Actor = actor,
                    DisplayName = displayName,
                    Role = role,
                    LastActiveAt = atUtc.ToIso(),
                };
                map[actor] = item;
            }
            if (!item.Sources.Contains(source, StringComparer.Ordinal))
                item.Sources.Add(source);
            if (string.IsNullOrWhiteSpace(item.DisplayName) && !string.IsNullOrWhiteSpace(displayName))
                item.DisplayName = displayName;
            if (string.IsNullOrWhiteSpace(item.Role) && !string.IsNullOrWhiteSpace(role))
                item.Role = role;
            if (atUtc.HasValue)
            {
                var current = TryParseUtc(item.LastActiveAt);
                if (current is null || atUtc.Value > current.Value)
                    item.LastActiveAt = atUtc.ToIso();
            }
        }

        var membershipsCol = gatewayDatabase.GetCollection<LlmGwMembership>("llmgw_memberships");
        var usersCol = gatewayDatabase.GetCollection<LlmGwUser>("llmgw_console_users");
        var opAuditsCol = gatewayDatabase.GetCollection<BsonDocument>("llmgw_operation_audits");
        var loginAuditsCol = gatewayDatabase.GetCollection<LlmGwLoginAudit>("llmgw_login_audits");

        var memberships = await membershipsCol.Find(x => x.TenantId == tenantId && x.Status == "active").ToListAsync(ct);
        var userIds = memberships.Select(m => m.UserId).Distinct(StringComparer.Ordinal).ToList();
        var users = userIds.Count == 0
            ? new List<LlmGwUser>()
            : await usersCol.Find(u => userIds.Contains(u.Id)).ToListAsync(ct);
        var userById = users.ToDictionary(u => u.Id, StringComparer.Ordinal);
        foreach (var m in memberships)
        {
            if (userById.TryGetValue(m.UserId, out var u))
                Touch(u.Username, "member", u.LastLoginAt ?? m.UpdatedAt, u.DisplayName, m.Role);
        }

        var recentOps = await opAuditsCol
            .Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId))
            .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
            .Project(Builders<BsonDocument>.Projection.Include("ActorUsername").Include("CreatedAt"))
            .Limit(2000)
            .ToListAsync(ct);
        foreach (var d in recentOps)
            Touch(d.AsNullableString("ActorUsername"), "audit", d.AsNullableUtcDateTime("CreatedAt"));

        var recentLogins = await loginAuditsCol
            .Find(x => x.TenantId == tenantId)
            .Sort(Builders<LlmGwLoginAudit>.Sort.Descending(x => x.CreatedAt))
            .Limit(1000)
            .ToListAsync(ct);
        foreach (var l in recentLogins)
            Touch(l.Username, "login", l.CreatedAt);

        return map.Values
            .OrderByDescending(x => TryParseUtc(x.LastActiveAt) ?? DateTime.MinValue)
            .ThenBy(x => x.Actor, StringComparer.OrdinalIgnoreCase)
            .Take(200)
            .ToList();
    }

    public static async Task<UserTimelineResponseDto> BuildUserTimelineAsync(
        IMongoDatabase gatewayDatabase,
        string tenantId,
        string actor,
        DateTime fromUtc,
        DateTime toUtc,
        string category,
        CancellationToken ct)
    {
        var items = new List<UserTimelineItemDto>();
        var summary = new UserTimelineSummaryDto();

        // 解析操作者关联的 userId、externalUserId 与名下 Service Keys
        var usersCol = gatewayDatabase.GetCollection<LlmGwUser>("llmgw_console_users");
        var matchedUser = await usersCol
            .Find(u => u.Username == actor)
            .FirstOrDefaultAsync(ct);
        var userIds = new HashSet<string>(StringComparer.Ordinal);
        if (matchedUser is not null)
        {
            userIds.Add(matchedUser.Id);
            if (!string.IsNullOrWhiteSpace(matchedUser.ExternalSubjectId))
            {
                var sep = matchedUser.ExternalSubjectId.IndexOf(':');
                if (sep > 0 && sep < matchedUser.ExternalSubjectId.Length - 1)
                {
                    var extId = matchedUser.ExternalSubjectId[(sep + 1)..].Trim();
                    if (extId.Length > 0) userIds.Add(extId);
                }
            }
        }

        // 1. 登录认证审计
        if (category is "all" or "auth")
        {
            var loginAuditsCol = gatewayDatabase.GetCollection<LlmGwLoginAudit>("llmgw_login_audits");
            var loginRows = await loginAuditsCol
                .Find(x => x.TenantId == tenantId
                           && x.Username == actor
                           && x.CreatedAt >= fromUtc
                           && x.CreatedAt <= toUtc)
                .Sort(Builders<LlmGwLoginAudit>.Sort.Descending(x => x.CreatedAt))
                .Limit(200)
                .ToListAsync(ct);

            foreach (var row in loginRows)
            {
                if (!string.IsNullOrWhiteSpace(row.UserId))
                    userIds.Add(row.UserId!);
                summary.AuthCount++;
                items.Add(new UserTimelineItemDto
                {
                    Id = $"login:{row.Id}",
                    Category = "auth",
                    Source = "login_audit",
                    Timestamp = row.CreatedAt.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
                    Title = row.Success ? "登录控制台成功" : "登录控制台失败",
                    Action = row.Success ? "auth.login.succeeded" : "auth.login.failed",
                    TargetType = "llmgw_console_user",
                    TargetId = row.UserId,
                    TargetName = row.Username,
                    Success = row.Success,
                    Reason = row.Reason,
                    RemoteIp = row.RemoteIp,
                    UserAgent = row.UserAgent,
                    ChangesJson = "{}",
                });
            }
        }

        // 2. 操作、配置、密钥与 MCP 审计（含不可篡改哈希链验证状态）
        if (category is "all" or "auth" or "config" or "key" or "mcp")
        {
            var opAuditsCol = gatewayDatabase.GetCollection<BsonDocument>("llmgw_operation_audits");
            var fb = Builders<BsonDocument>.Filter;
            var actorFilter = userIds.Count > 0
                ? fb.Or(fb.Eq("ActorUsername", actor), fb.In("ActorUserId", userIds))
                : fb.Eq("ActorUsername", actor);
            var opDocs = await opAuditsCol
                .Find(fb.And(
                    fb.Eq("TenantId", tenantId),
                    actorFilter,
                    fb.Gte("CreatedAt", fromUtc),
                    fb.Lte("CreatedAt", toUtc)))
                .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
                .Limit(300)
                .ToListAsync(ct);

            foreach (var doc in opDocs)
            {
                var action = doc.GetStringOrEmpty("Action");
                var itemCat = ClassifyAuditAction(action);
                if (category != "all" && !string.Equals(category, itemCat, StringComparison.OrdinalIgnoreCase))
                    continue;

                if (itemCat == "auth") summary.AuthCount++;
                else if (itemCat == "key") summary.KeyCount++;
                else if (itemCat == "mcp") summary.McpCount++;
                else summary.ConfigCount++;

                var chainInfo = MapChainIndexItem(doc, tenantId);
                var changesJson = doc.TryGetValue("Changes", out var cVal) && !cVal.IsBsonNull
                    ? cVal.ToString() ?? "{}"
                    : "{}";

                items.Add(new UserTimelineItemDto
                {
                    Id = doc.GetStringOrEmpty("_id"),
                    Category = itemCat,
                    Source = "operation_audit",
                    Timestamp = doc.AsNullableUtcDateTime("CreatedAt").ToIso() ?? string.Empty,
                    Title = action,
                    Action = action,
                    TargetType = doc.AsNullableString("TargetType"),
                    TargetId = doc.AsNullableString("TargetId"),
                    TargetName = doc.AsNullableString("TargetName"),
                    Success = doc.AsNullableBool("Success") ?? false,
                    Reason = doc.AsNullableString("Reason"),
                    RemoteIp = doc.AsNullableString("RemoteIp"),
                    UserAgent = doc.AsNullableString("UserAgent"),
                    ChangesJson = changesJson,
                    ChainStatus = chainInfo.ChainStatus,
                    ChainVersion = chainInfo.ChainVersion,
                    ChainSequence = chainInfo.ChainSequence,
                    PrevEntryHash = chainInfo.PrevEntryHash,
                    PayloadDigest = chainInfo.PayloadDigest,
                    EntryHash = chainInfo.EntryHash,
                    ChainVerified = chainInfo.Verified,
                });
            }
        }

        // 3. 该用户及名下 Service Keys 触发的 LLM 请求（按小时 + 调用方聚合，带代表 requestId 跳转）
        if (category is "all" or "traffic")
        {
            var keysCol = gatewayDatabase.GetCollection<BsonDocument>("llmgw_service_keys");
            var kfb = Builders<BsonDocument>.Filter;
            var keyOwnerFilter = userIds.Count > 0
                ? kfb.Or(kfb.Eq("CreatedByUsername", actor), kfb.In("CreatedByUserId", userIds))
                : kfb.Eq("CreatedByUsername", actor);
            var ownedKeys = await keysCol
                .Find(kfb.And(kfb.Eq("TenantId", tenantId), keyOwnerFilter))
                .Project(Builders<BsonDocument>.Projection.Include("_id"))
                .Limit(200)
                .ToListAsync(ct);
            var ownedKeyIds = ownedKeys
                .Select(k => k.GetStringOrEmpty("_id"))
                .Where(id => id.Length > 0)
                .ToList();

            var trafficActors = new List<FilterDefinition<BsonDocument>>();
            var lfb = Builders<BsonDocument>.Filter;
            if (userIds.Count > 0)
                trafficActors.Add(lfb.In("UserId", userIds));
            trafficActors.Add(lfb.Eq("Username", actor));
            if (ownedKeyIds.Count > 0)
                trafficActors.Add(lfb.In("ServiceKeyId", ownedKeyIds));

            var logsCol = gatewayDatabase.GetCollection<BsonDocument>("llmrequestlogs");
            var logFilter = lfb.And(
                lfb.Eq("TenantId", tenantId),
                lfb.Gte("StartedAt", fromUtc),
                lfb.Lte("StartedAt", toUtc),
                lfb.Or(trafficActors));

            var buckets = await logsCol.Aggregate(new AggregateOptions { AllowDiskUse = true })
                .Match(logFilter)
                .Project(new BsonDocument
                {
                    { "HourBucket", new BsonDocument("$dateToString", new BsonDocument { { "format", "%Y-%m-%dT%H:00:00.000Z" }, { "date", "$StartedAt" } }) },
                    { "AppCallerCode", new BsonDocument("$ifNull", new BsonArray { "$AppCallerCode", "default" }) },
                    { "Status", "$Status" },
                    { "RequestId", "$RequestId" },
                    { "Model", "$Model" },
                    { "PlatformName", "$PlatformName" },
                    { "InputTokens", new BsonDocument("$ifNull", new BsonArray { "$InputTokens", 0 }) },
                    { "OutputTokens", new BsonDocument("$ifNull", new BsonArray { "$OutputTokens", 0 }) },
                    { "EstimatedCostUsd", new BsonDocument("$ifNull", new BsonArray { "$EstimatedCostUsd", 0 }) },
                    { "EstimatedCost", new BsonDocument("$ifNull", new BsonArray { "$EstimatedCost", 0 }) },
                    { "EstimatedCostCurrency", "$EstimatedCostCurrency" },
                })
                .Group(new BsonDocument
                {
                    {
                        "_id",
                        new BsonDocument
                        {
                            { "Hour", "$HourBucket" },
                            { "Caller", "$AppCallerCode" },
                        }
                    },
                    { "Requests", new BsonDocument("$sum", 1) },
                    { "Failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                    { "Tokens", new BsonDocument("$sum", new BsonDocument("$add", new BsonArray { "$InputTokens", "$OutputTokens" })) },
                    { "CostUsd", new BsonDocument("$sum", "$EstimatedCostUsd") },
                    { "CostCny", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$EstimatedCostCurrency", "CNY" }), "$EstimatedCost", 0 })) },
                    { "SampleRequestId", new BsonDocument("$first", "$RequestId") },
                    { "SampleModel", new BsonDocument("$first", "$Model") },
                    { "SamplePlatform", new BsonDocument("$first", "$PlatformName") },
                })
                .Sort(new BsonDocument("_id.Hour", -1))
                .Limit(120)
                .ToListAsync(ct);

            foreach (var b in buckets)
            {
                var idDoc = b["_id"].AsBsonDocument;
                var hourIso = idDoc.AsNullableString("Hour") ?? string.Empty;
                var caller = idDoc.AsNullableString("Caller") ?? "default";
                var reqCount = b.AsNullableLong("Requests") ?? 0;
                var failedCount = b.AsNullableLong("Failed") ?? 0;
                var tokens = b.AsNullableLong("Tokens") ?? 0;
                var costUsd = Math.Round(b.AsNullableDecimal("CostUsd") ?? 0m, 6);
                var costCny = Math.Round(b.AsNullableDecimal("CostCny") ?? 0m, 6);
                var sampleReqId = b.AsNullableString("SampleRequestId");
                var sampleModel = b.AsNullableString("SampleModel");
                var samplePlatform = b.AsNullableString("SamplePlatform");

                summary.TrafficBuckets++;
                summary.TrafficRequests += reqCount;
                summary.TrafficFailed += failedCount;
                summary.TrafficCostUsd += costUsd;
                summary.TrafficCostCny += costCny;

                items.Add(new UserTimelineItemDto
                {
                    Id = $"traffic:{hourIso}:{caller}",
                    Category = "traffic",
                    Source = "llm_request_logs",
                    Timestamp = hourIso,
                    Title = $"调用 {caller} · {reqCount} 次请求",
                    Action = "traffic.hourly_aggregate",
                    TargetType = "llmrequestlogs",
                    TargetId = sampleReqId,
                    TargetName = caller,
                    Success = failedCount == 0,
                    Reason = failedCount > 0 ? $"其中 {failedCount} 次请求失败" : null,
                    ChangesJson = "{}",
                    RequestCount = reqCount,
                    FailedCount = failedCount,
                    TotalTokens = tokens,
                    EstimatedCostUsd = costUsd,
                    EstimatedCostCny = costCny,
                    RepresentativeRequestId = sampleReqId,
                    AppCallerCode = caller,
                    Model = sampleModel,
                    PlatformName = samplePlatform,
                });
            }
        }

        items.Sort((a, b) => string.CompareOrdinal(b.Timestamp, a.Timestamp));
        summary.TotalEvents = items.Count;
        summary.TrafficCostUsd = Math.Round(summary.TrafficCostUsd, 6);
        summary.TrafficCostCny = Math.Round(summary.TrafficCostCny, 6);

        return new UserTimelineResponseDto
        {
            Actor = actor,
            From = fromUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
            To = toUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
            Category = category,
            Summary = summary,
            Items = items,
        };
    }

    public static string ClassifyAuditAction(string? action)
    {
        if (string.IsNullOrWhiteSpace(action)) return "config";
        var a = action.Trim().ToLowerInvariant();
        if (a.StartsWith("mcp.", StringComparison.Ordinal)) return "mcp";
        if (a.StartsWith("service_key.", StringComparison.Ordinal)
            || a.StartsWith("team_key_request.", StringComparison.Ordinal)
            || a.Contains("api_key", StringComparison.Ordinal)
            || a.Contains("key_request", StringComparison.Ordinal))
            return "key";
        if (a.StartsWith("auth.", StringComparison.Ordinal)
            || a.Contains("password", StringComparison.Ordinal)
            || a.Contains("login", StringComparison.Ordinal)
            || a.Contains("session", StringComparison.Ordinal))
            return "auth";
        return "config";
    }

    public static AuditChainIndexItemDto MapChainIndexItem(BsonDocument doc, string tenantId)
    {
        if (AuditHashChain.IsPendingDocument(doc))
        {
            return new AuditChainIndexItemDto
            {
                Id = doc.GetStringOrEmpty("_id"),
                ChainStatus = "pending",
                Verified = null,
                VerificationNote = "两阶段操作进行中，完成后自动封印上链",
            };
        }

        if (!AuditHashChain.IsChainedDocument(doc))
        {
            return new AuditChainIndexItemDto
            {
                Id = doc.GetStringOrEmpty("_id"),
                ChainStatus = "legacy",
                Verified = null,
                VerificationNote = "历史记录（哈希链启用前写入）",
            };
        }

        var (ok, reason) = AuditHashChain.VerifySingleEntry(doc, tenantId);
        return new AuditChainIndexItemDto
        {
            Id = doc.GetStringOrEmpty("_id"),
            ChainStatus = ok ? "sealed" : "tampered",
            ChainVersion = doc.AsNullableString(AuditHashChain.FieldVersion),
            ChainSequence = AuditHashChain.ReadLong(doc, AuditHashChain.FieldSequence),
            PrevEntryHash = doc.AsNullableString(AuditHashChain.FieldPrevHash),
            PayloadDigest = doc.AsNullableString(AuditHashChain.FieldPayloadDigest),
            EntryHash = doc.AsNullableString(AuditHashChain.FieldEntryHash),
            ChainOccurredAt = doc.AsNullableString(AuditHashChain.FieldOccurredAt),
            Verified = ok,
            VerificationNote = ok ? "单条摘要与哈希校验通过" : reason,
        };
    }

    private static DateTime? TryParseUtc(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        return DateTime.TryParse(
            raw.Trim(),
            CultureInfo.InvariantCulture,
            DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal,
            out var parsed)
            ? DateTime.SpecifyKind(parsed, DateTimeKind.Utc)
            : null;
    }
}
