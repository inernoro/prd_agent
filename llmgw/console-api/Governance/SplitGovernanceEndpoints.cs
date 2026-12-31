using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Audits;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;

namespace PrdAgent.LlmGw.Governance;

public sealed class PlatformTenantLimitDto
{
    public decimal? MonthlyBudgetUsd { get; set; }
    public decimal? BudgetReservationUsd { get; set; }
    public int? RateLimitPerMinute { get; set; }
    public decimal SpentUsd30d { get; set; }
    public decimal SpentCny30d { get; set; }
    public long Calls30d { get; set; }
}

public sealed class ProviderQuotaSummaryDto
{
    public string PlatformId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string PlatformType { get; set; } = string.Empty;
    public bool Enabled { get; set; }
    public bool HasKey { get; set; }
    public int ModelCount { get; set; }
    public int PocketGroupCount { get; set; }
    public int TotalPockets { get; set; }
    public int HealthyPockets { get; set; }
    public long Calls30d { get; set; }
    public long Failed30d { get; set; }
    public decimal EstimatedCostUsd30d { get; set; }
}

public sealed class PlatformServiceKeyPanoramaDto
{
    public string Id { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string KeyPrefix { get; set; } = "gwk_";
    public string? TeamId { get; set; }
    public string? TeamName { get; set; }
    public string? CreatedByUsername { get; set; }
    public string ClientCode { get; set; } = string.Empty;
    public string Environment { get; set; } = string.Empty;
    public string Purpose { get; set; } = string.Empty;
    public List<string> Scopes { get; set; } = new();
    public List<string> AppCallerCodes { get; set; } = new();
    public bool Enabled { get; set; }
    public string RotationState { get; set; } = "active";
    public int? RateLimitPerMinute { get; set; }
    public decimal? MonthlyBudgetUsd { get; set; }
    public long Calls30d { get; set; }
    public long Failed30d { get; set; }
    public decimal EstimatedCostUsd30d { get; set; }
    public decimal EstimatedCostCny30d { get; set; }
    public string? LastUsedAt { get; set; }
    public string? ExpiresAt { get; set; }
    public string? CreatedAt { get; set; }
    public List<string> RiskFlags { get; set; } = new();
}

public sealed class PlatformGovernanceResponseDto
{
    public PlatformTenantLimitDto TenantLimits { get; set; } = new();
    public List<ProviderQuotaSummaryDto> ProviderQuotas { get; set; } = new();
    public List<PlatformServiceKeyPanoramaDto> ServiceKeys { get; set; } = new();
    public int TotalKeys { get; set; }
    public int ActiveKeys { get; set; }
    public int HighRiskKeys { get; set; }
    public string GeneratedAt { get; set; } = string.Empty;
}

public sealed class TeamGovernanceCardDto
{
    public string TeamId { get; set; } = string.Empty;
    public string TeamName { get; set; } = string.Empty;
    public string Status { get; set; } = "active";
    public int MemberCount { get; set; }
    public int KeyCount { get; set; }
    public int ActiveKeyCount { get; set; }
    public int McpKeyCount { get; set; }
    public decimal? MonthlyBudgetUsd { get; set; }
    public int? RateLimitPerMinute { get; set; }
    public decimal SpentUsd30d { get; set; }
    public decimal SpentCny30d { get; set; }
    public long Calls30d { get; set; }
    public long Failed30d { get; set; }
    public double? UtilizationPercent { get; set; }
    public string? UpdatedAt { get; set; }
}

public sealed class TeamKeyRequestDto
{
    public string Id { get; set; } = string.Empty;
    public string TeamId { get; set; } = string.Empty;
    public string TeamName { get; set; } = string.Empty;
    public string RequesterUsername { get; set; } = string.Empty;
    public string Purpose { get; set; } = string.Empty;
    public decimal? MonthlyBudgetUsd { get; set; }
    public int RateLimitPerMinute { get; set; } = 60;
    public List<string> AllowedModels { get; set; } = new();
    public bool AllowTeamMcp { get; set; }
    public string Status { get; set; } = "pending";
    public string? ReviewedBy { get; set; }
    public string? ReviewedAt { get; set; }
    public string? ReviewNote { get; set; }
    public string? IssuedKeyId { get; set; }
    public string? IssuedKeyPrefix { get; set; }
    public string CreatedAt { get; set; } = string.Empty;
}

public sealed class TeamMcpEndpointInfoDto
{
    public string JsonRpcPath { get; set; } = "/gw/mcp";
    public string Transport { get; set; } = "JSON-RPC 2.0 over HTTP POST";
    public string AuthHeader { get; set; } = "Authorization: Bearer <team-mcp-key>";
    public string RequiredScope { get; set; } = "mcp";
    public List<string> SupportedMethods { get; set; } = ["initialize", "tools/list", "tools/call"];
}

public sealed class TeamGovernanceResponseDto
{
    public List<TeamGovernanceCardDto> Teams { get; set; } = new();
    public List<TeamKeyRequestDto> KeyRequests { get; set; } = new();
    public int PendingRequestCount { get; set; }
    public TeamMcpEndpointInfoDto McpEndpoint { get; set; } = new();
    public string GeneratedAt { get; set; } = string.Empty;
}

public sealed class CreateTeamKeyRequestDto
{
    public string? TeamId { get; set; }
    public string? Purpose { get; set; }
    public decimal? MonthlyBudgetUsd { get; set; }
    public int? RateLimitPerMinute { get; set; }
    public List<string>? AllowedModels { get; set; }
    public bool AllowTeamMcp { get; set; }
}

public sealed class ReviewTeamKeyRequestDto
{
    /// <summary>approve | reject</summary>
    public string? Decision { get; set; }
    public string? Note { get; set; }
    public int? RateLimitPerMinute { get; set; }
    public int? ExpiresInDays { get; set; }
}

public sealed class ReviewTeamKeyResponseDto
{
    public TeamKeyRequestDto Request { get; set; } = new();
    public string? IssuedKeyId { get; set; }
    public string? IssuedKeyPrefix { get; set; }
    public string? IssuedKeyPlaintext { get; set; }
    public string Message { get; set; } = string.Empty;
}

public sealed class UpdateTeamBudgetRequestDto
{
    public decimal? MonthlyBudgetUsd { get; set; }
    public int? RateLimitPerMinute { get; set; }
    public string? Notes { get; set; }
}

/// <summary>
/// 平台级治理与用户/团队级治理拆分端点：
/// - GET /gw/governance/platform（平台管理员全景观测所有供应方额度、硬限制与所有用户/团队 Service Keys）
/// - GET /gw/governance/teams（团队维度预算、消耗、成员与密钥申请队列）
/// - POST /gw/governance/team-key-requests（成员自助申请团队限额密钥 + 可选 MCP 权限）
/// - POST /gw/governance/team-key-requests/{id}/review（管理员一键批准并签发一次明文受限密钥，或驳回）
/// - PATCH /gw/governance/teams/{teamId}/budget（设置团队月度预算与速率上限）
/// </summary>
public static class SplitGovernanceEndpoints
{
    public const string TeamBudgetsCollection = "llmgw_team_budgets";
    public const string TeamKeyRequestsCollection = "llmgw_team_key_requests";

    public static void MapSplitGovernanceEndpoints(
        this WebApplication app,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        IConfiguration config,
        JsonSerializerOptions jsonOptions,
        string internalTenantId)
    {
        _ = config;

        app.MapGet("/gw/governance/platform", async (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            if (access.Role is not (LlmGwTenantRoles.Owner or LlmGwTenantRoles.Admin or LlmGwTenantRoles.Billing))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("FORBIDDEN", "仅平台 Owner、Admin 或 Billing 可查看全平台治理视角；团队成员请切换到「用户与团队治理」。"),
                    jsonOptions,
                    statusCode: 403);
            }

            var result = await BuildPlatformGovernanceAsync(
                gatewayDatabase, mapDatabase, access.TenantId, internalTenantId, http.RequestAborted);
            return Results.Json(ApiEnvelope<PlatformGovernanceResponseDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("UsageRead");

        app.MapGet("/gw/governance/teams", async (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            var isPlatformWide = access.Role is LlmGwTenantRoles.Owner or LlmGwTenantRoles.Admin or LlmGwTenantRoles.Billing;
            var result = await BuildTeamGovernanceAsync(
                gatewayDatabase, access.TenantId,
                allowedTeamIds: isPlatformWide ? null : access.TeamIds,
                http.RequestAborted);
            return Results.Json(ApiEnvelope<TeamGovernanceResponseDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("UsageRead");

        app.MapPost("/gw/governance/team-key-requests", async (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            var req = await ReadJsonAsync<CreateTeamKeyRequestDto>(http, jsonOptions);
            if (req is null || string.IsNullOrWhiteSpace(req.TeamId) || string.IsNullOrWhiteSpace(req.Purpose))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_INPUT", "申请团队与用途说明为必填项。"),
                    jsonOptions,
                    statusCode: 400);
            }

            var teamId = req.TeamId.Trim();
            var isAdmin = access.Role is LlmGwTenantRoles.Owner or LlmGwTenantRoles.Admin;
            if (!isAdmin && !access.TeamIds.Contains(teamId, StringComparer.Ordinal))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("TEAM_SCOPE_DENIED", "您只能为自己所属的团队提交密钥申请。"),
                    jsonOptions,
                    statusCode: 403);
            }

            var teamsCol = gatewayDatabase.GetCollection<LlmGwTeam>("llmgw_teams");
            var team = await teamsCol.Find(t => t.Id == teamId && t.TenantId == access.TenantId && t.Status == "active")
                .FirstOrDefaultAsync(http.RequestAborted);
            if (team is null)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("TEAM_NOT_FOUND", "目标团队不存在或已停用。"),
                    jsonOptions,
                    statusCode: 404);
            }

            if (req.MonthlyBudgetUsd is < 0 or > 1_000_000m)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_BUDGET", "月度预算须在 0 到 1,000,000 USD 之间。"),
                    jsonOptions,
                    statusCode: 400);
            }

            var rpm = Math.Clamp(req.RateLimitPerMinute ?? 60, 1, 100_000);
            var allowedModels = (req.AllowedModels ?? new List<string>())
                .Select(x => x.Trim())
                .Where(x => x.Length > 0 && x != "*")
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Take(30)
                .ToList();

            var now = AuditHashChain.NormalizeToMillisecondUtc(DateTime.UtcNow);
            var id = Guid.NewGuid().ToString("N");
            var doc = new BsonDocument
            {
                { "_id", id },
                { "TenantId", access.TenantId },
                { "TeamId", team.Id },
                { "TeamName", team.Name },
                { "RequesterUserId", access.UserId },
                { "RequesterUsername", access.Username },
                { "Purpose", req.Purpose.Trim() },
                { "MonthlyBudgetUsd", req.MonthlyBudgetUsd.HasValue ? new BsonDecimal128(req.MonthlyBudgetUsd.Value) : BsonNull.Value },
                { "RateLimitPerMinute", rpm },
                { "AllowedModels", new BsonArray(allowedModels) },
                { "AllowTeamMcp", req.AllowTeamMcp },
                { "Status", "pending" },
                { "ReviewedBy", BsonNull.Value },
                { "ReviewedAt", BsonNull.Value },
                { "ReviewNote", BsonNull.Value },
                { "IssuedKeyId", BsonNull.Value },
                { "IssuedKeyPrefix", BsonNull.Value },
                { "CreatedAt", now },
                { "UpdatedAt", now },
            };

            var reqsCol = gatewayDatabase.GetCollection<BsonDocument>(TeamKeyRequestsCollection);
            await reqsCol.InsertOneAsync(doc, cancellationToken: http.RequestAborted);

            await AuditHashChain.WriteChainedAuditAsync(
                gatewayDatabase.GetCollection<BsonDocument>("llmgw_operation_audits"),
                access.TenantId,
                team.Id,
                "team_key_request.create",
                TeamKeyRequestsCollection,
                id,
                $"{team.Name} 密钥申请",
                access.UserId,
                access.Username,
                true,
                null,
                new BsonDocument
                {
                    { "teamId", team.Id },
                    { "purpose", req.Purpose.Trim() },
                    { "monthlyBudgetUsd", req.MonthlyBudgetUsd.HasValue ? new BsonDecimal128(req.MonthlyBudgetUsd.Value) : BsonNull.Value },
                    { "allowTeamMcp", req.AllowTeamMcp },
                },
                http.Connection.RemoteIpAddress?.ToString(),
                http.Request.Headers.UserAgent.ToString(),
                http.RequestAborted);

            return Results.Json(ApiEnvelope<TeamKeyRequestDto>.Ok(MapKeyRequest(doc)), jsonOptions);
        }).RequireAuthorization("UsageRead");

        app.MapPost("/gw/governance/team-key-requests/{id}/review", async (HttpContext http, string id) =>
        {
            var access = TenantAccess.GetRequired(http);
            var req = await ReadJsonAsync<ReviewTeamKeyRequestDto>(http, jsonOptions);
            var decision = req?.Decision?.Trim().ToLowerInvariant();
            if (decision is not ("approve" or "reject"))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_DECISION", "decision 仅支持 approve 或 reject。"),
                    jsonOptions,
                    statusCode: 400);
            }

            var outcome = await ReviewTeamKeyRequestAsync(
                gatewayDatabase, access.TenantId, access.UserId, access.Username,
                id, decision, req?.Note, req?.RateLimitPerMinute, req?.ExpiresInDays,
                http.Connection.RemoteIpAddress?.ToString(),
                http.Request.Headers.UserAgent.ToString(),
                http.RequestAborted);

            if (!outcome.Ok)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail(outcome.ErrorCode ?? "REVIEW_FAILED", outcome.ErrorMessage ?? "审批失败"),
                    jsonOptions,
                    statusCode: outcome.StatusCode);
            }

            return Results.Json(ApiEnvelope<ReviewTeamKeyResponseDto>.Ok(outcome.Result!), jsonOptions);
        }).RequireAuthorization("OrganizationWrite");

        app.MapPatch("/gw/governance/teams/{teamId}/budget", async (HttpContext http, string teamId) =>
        {
            var access = TenantAccess.GetRequired(http);
            var req = await ReadJsonAsync<UpdateTeamBudgetRequestDto>(http, jsonOptions);
            if (req is null)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_INPUT", "请求体不能为空。"),
                    jsonOptions,
                    statusCode: 400);
            }
            if (req.MonthlyBudgetUsd is < 0 or > 1_000_000m)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_BUDGET", "团队月度预算须在 0 到 1,000,000 USD 之间。"),
                    jsonOptions,
                    statusCode: 400);
            }
            if (req.RateLimitPerMinute is < 1 or > 100_000)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_RATE_LIMIT", "团队速率上限须在 1 到 100,000 RPM 之间。"),
                    jsonOptions,
                    statusCode: 400);
            }

            var teamsCol = gatewayDatabase.GetCollection<LlmGwTeam>("llmgw_teams");
            var team = await teamsCol.Find(t => t.Id == teamId && t.TenantId == access.TenantId)
                .FirstOrDefaultAsync(http.RequestAborted);
            if (team is null)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("TEAM_NOT_FOUND", "团队不存在。"),
                    jsonOptions,
                    statusCode: 404);
            }

            var now = AuditHashChain.NormalizeToMillisecondUtc(DateTime.UtcNow);
            var budgetsCol = gatewayDatabase.GetCollection<BsonDocument>(TeamBudgetsCollection);
            var fb = Builders<BsonDocument>.Filter;
            var doc = new BsonDocument
            {
                { "_id", teamId },
                { "TenantId", access.TenantId },
                { "TeamId", teamId },
                { "MonthlyBudgetUsd", req.MonthlyBudgetUsd.HasValue ? new BsonDecimal128(req.MonthlyBudgetUsd.Value) : BsonNull.Value },
                { "RateLimitPerMinute", req.RateLimitPerMinute.HasValue ? req.RateLimitPerMinute.Value : BsonNull.Value },
                { "Notes", string.IsNullOrWhiteSpace(req.Notes) ? BsonNull.Value : req.Notes.Trim() },
                { "UpdatedBy", access.Username },
                { "UpdatedAt", now },
            };

            await budgetsCol.ReplaceOneAsync(
                fb.And(fb.Eq("_id", teamId), fb.Eq("TenantId", access.TenantId)),
                doc,
                new ReplaceOptions { IsUpsert = true },
                http.RequestAborted);

            await AuditHashChain.WriteChainedAuditAsync(
                gatewayDatabase.GetCollection<BsonDocument>("llmgw_operation_audits"),
                access.TenantId,
                teamId,
                "team.budget.update",
                TeamBudgetsCollection,
                teamId,
                team.Name,
                access.UserId,
                access.Username,
                true,
                req.Notes,
                new BsonDocument
                {
                    { "monthlyBudgetUsd", req.MonthlyBudgetUsd.HasValue ? new BsonDecimal128(req.MonthlyBudgetUsd.Value) : BsonNull.Value },
                    { "rateLimitPerMinute", req.RateLimitPerMinute.HasValue ? req.RateLimitPerMinute.Value : BsonNull.Value },
                },
                http.Connection.RemoteIpAddress?.ToString(),
                http.Request.Headers.UserAgent.ToString(),
                http.RequestAborted);

            return Results.Json(ApiEnvelope<object>.Ok(new
            {
                teamId,
                monthlyBudgetUsd = req.MonthlyBudgetUsd,
                rateLimitPerMinute = req.RateLimitPerMinute,
                updatedAt = now.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
            }), jsonOptions);
        }).RequireAuthorization("OrganizationWrite");
    }

    public static async Task<PlatformGovernanceResponseDto> BuildPlatformGovernanceAsync(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string tenantId,
        string internalTenantId,
        CancellationToken ct)
    {
        var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
        var nowUtc = DateTime.UtcNow;
        var from30d = nowUtc.AddDays(-30);
        var fb = Builders<BsonDocument>.Filter;

        var tenantsCol = gatewayDb.GetCollection<LlmGwTenant>("llmgw_tenants");
        var teamsCol = gatewayDb.GetCollection<LlmGwTeam>("llmgw_teams");
        var keysCol = gatewayDb.GetCollection<BsonDocument>("llmgw_service_keys");
        var logsCol = gatewayDb.GetCollection<BsonDocument>("llmrequestlogs");
        var gwPlatformsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_platforms");
        var mapPlatformsCol = mapDb.GetCollection<BsonDocument>("llmplatforms");
        var gwModelsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_models");
        var mapModelsCol = mapDb.GetCollection<BsonDocument>("llmmodels");
        var pocketsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_key_pocket_groups");

        var tenant = await tenantsCol.Find(t => t.Id == tenantId).FirstOrDefaultAsync(ct);
        var teams = await teamsCol.Find(t => t.TenantId == tenantId).ToListAsync(ct);
        var teamNames = teams.ToDictionary(t => t.Id, t => t.Name, StringComparer.Ordinal);

        var keyDocs = await keysCol.Find(fb.Eq("TenantId", tenantId))
            .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
            .Limit(500)
            .ToListAsync(ct);

        var gwPlatforms = await gwPlatformsCol.Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var mapPlatforms = isInternal
            ? await mapPlatformsCol.Find(fb.Empty).ToListAsync(ct)
            : new List<BsonDocument>();
        var gwPlatformIds = gwPlatforms.Select(p => p.GetStringOrEmpty("_id")).ToHashSet(StringComparer.Ordinal);
        var allPlatforms = gwPlatforms.Concat(mapPlatforms.Where(p => !gwPlatformIds.Contains(p.GetStringOrEmpty("_id")))).ToList();

        var gwModels = await gwModelsCol.Find(fb.Eq("TenantId", tenantId))
            .Project(Builders<BsonDocument>.Projection.Include("_id").Include("PlatformId"))
            .ToListAsync(ct);
        var mapModels = isInternal
            ? await mapModelsCol.Find(fb.Empty)
                .Project(Builders<BsonDocument>.Projection.Include("_id").Include("PlatformId"))
                .ToListAsync(ct)
            : new List<BsonDocument>();
        var gwModelIds = gwModels.Select(m => m.GetStringOrEmpty("_id")).ToHashSet(StringComparer.Ordinal);
        var modelCountByPlatform = gwModels
            .Concat(mapModels.Where(m => !gwModelIds.Contains(m.GetStringOrEmpty("_id"))))
            .GroupBy(m => m.AsNullableString("PlatformId") ?? string.Empty, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);

        var pocketDocs = await pocketsCol.Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var pocketSummaryByPlatform = new Dictionary<string, (int Groups, int Total, int Healthy)>(StringComparer.Ordinal);
        foreach (var pg in pocketDocs)
        {
            var pid = pg.AsNullableString("PlatformId") ?? string.Empty;
            if (pid.Length == 0) continue;
            var total = 0;
            var healthy = 0;
            if (pg.TryGetValue("Slots", out var slotsVal) && slotsVal.IsBsonArray)
            {
                foreach (var s in slotsVal.AsBsonArray)
                {
                    if (!s.IsBsonDocument) continue;
                    total++;
                    var state = s.AsBsonDocument.AsNullableString("State")?.ToLowerInvariant();
                    if (state is "ready" or "active" or "healthy" or "ok" or null)
                        healthy++;
                }
            }
            var prev = pocketSummaryByPlatform.GetValueOrDefault(pid);
            pocketSummaryByPlatform[pid] = (prev.Groups + 1, prev.Total + total, prev.Healthy + healthy);
        }

        // 聚合近 30 天各 Key 与各平台调用/费用
        var logMatch = fb.And(
            fb.Eq("TenantId", tenantId),
            fb.Gte("StartedAt", from30d),
            fb.Lte("StartedAt", nowUtc),
            fb.Ne("IsHealthProbe", true));

        var keyAgg = await logsCol.Aggregate(new AggregateOptions { AllowDiskUse = true })
            .Match(logMatch)
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument("$ifNull", new BsonArray { "$ServiceKeyId", "" }) },
                { "Calls", new BsonDocument("$sum", 1) },
                { "Failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                { "CostUsd", new BsonDocument("$sum", new BsonDocument("$ifNull", new BsonArray { "$EstimatedCostUsd", 0 })) },
                { "CostCny", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$EstimatedCostCurrency", "CNY" }), new BsonDocument("$ifNull", new BsonArray { "$EstimatedCost", 0 }), 0 })) },
            })
            .ToListAsync(ct);

        var keyStats = new Dictionary<string, (long Calls, long Failed, decimal CostUsd, decimal CostCny)>(StringComparer.Ordinal);
        long totalCalls30d = 0;
        decimal totalUsd30d = 0m;
        decimal totalCny30d = 0m;
        foreach (var row in keyAgg)
        {
            var kid = row.AsNullableString("_id") ?? string.Empty;
            var calls = row.AsNullableLong("Calls") ?? 0;
            var failed = row.AsNullableLong("Failed") ?? 0;
            var usd = row.AsNullableDecimal("CostUsd") ?? 0m;
            var cny = row.AsNullableDecimal("CostCny") ?? 0m;
            totalCalls30d += calls;
            totalUsd30d += usd;
            totalCny30d += cny;
            if (kid.Length > 0) keyStats[kid] = (calls, failed, usd, cny);
        }

        var platAgg = await logsCol.Aggregate(new AggregateOptions { AllowDiskUse = true })
            .Match(logMatch)
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument("$ifNull", new BsonArray { "$PlatformId", "" }) },
                { "Calls", new BsonDocument("$sum", 1) },
                { "Failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                { "CostUsd", new BsonDocument("$sum", new BsonDocument("$ifNull", new BsonArray { "$EstimatedCostUsd", 0 })) },
            })
            .ToListAsync(ct);
        var platStats = platAgg
            .Where(r => !string.IsNullOrWhiteSpace(r.AsNullableString("_id")))
            .ToDictionary(
                r => r.AsNullableString("_id")!,
                r => (
                    Calls: r.AsNullableLong("Calls") ?? 0,
                    Failed: r.AsNullableLong("Failed") ?? 0,
                    CostUsd: r.AsNullableDecimal("CostUsd") ?? 0m),
                StringComparer.Ordinal);

        var providerQuotas = allPlatforms.Select(p =>
        {
            var pid = p.GetStringOrEmpty("_id");
            var ps = platStats.GetValueOrDefault(pid);
            var pk = pocketSummaryByPlatform.GetValueOrDefault(pid);
            return new ProviderQuotaSummaryDto
            {
                PlatformId = pid,
                Name = p.AsNullableString("Name") ?? pid,
                PlatformType = p.AsNullableString("PlatformType") ?? "openai",
                Enabled = p.AsNullableBool("Enabled") ?? true,
                HasKey = !string.IsNullOrWhiteSpace(p.AsNullableString("ApiKeyEncrypted")),
                ModelCount = modelCountByPlatform.GetValueOrDefault(pid),
                PocketGroupCount = pk.Groups,
                TotalPockets = pk.Total,
                HealthyPockets = pk.Healthy,
                Calls30d = ps.Calls,
                Failed30d = ps.Failed,
                EstimatedCostUsd30d = Math.Round(ps.CostUsd, 4),
            };
        })
        .OrderByDescending(p => p.Calls30d)
        .ThenBy(p => p.Name, StringComparer.OrdinalIgnoreCase)
        .ToList();

        var serviceKeyItems = keyDocs.Select(k =>
        {
            var id = k.GetStringOrEmpty("_id");
            var tid = k.AsNullableString("TeamId");
            var enabled = k.AsNullableBool("Enabled") ?? false;
            var scopes = k.AsStringList("Scopes");
            var callers = k.AsStringList("AppCallerCodes");
            var expiresAt = k.AsNullableUtcDateTime("ExpiresAt");
            var lastUsedAt = k.AsNullableUtcDateTime("LastUsedAt");
            var stats = keyStats.GetValueOrDefault(id);
            var monthlyBudget = k.AsNullableDecimal("MonthlyBudgetUsd");
            var riskFlags = ComputeKeyRiskFlags(enabled, scopes, callers, expiresAt, lastUsedAt, stats.CostUsd, monthlyBudget, nowUtc);

            return new PlatformServiceKeyPanoramaDto
            {
                Id = id,
                Name = k.AsNullableString("Name") ?? id,
                KeyPrefix = k.AsNullableString("KeyPrefix") ?? "gwk_",
                TeamId = tid,
                TeamName = tid is not null && teamNames.TryGetValue(tid, out var tn) ? tn : null,
                CreatedByUsername = k.AsNullableString("CreatedByUsername"),
                ClientCode = k.AsNullableString("ClientCode") ?? k.AsNullableString("SourceSystem") ?? "external",
                Environment = k.AsNullableString("Environment") ?? "production",
                Purpose = k.AsNullableString("Purpose") ?? "external-platform",
                Scopes = scopes,
                AppCallerCodes = callers,
                Enabled = enabled,
                RotationState = k.AsNullableString("RotationState") ?? (enabled ? "active" : "revoked"),
                RateLimitPerMinute = k.AsNullableInt("RateLimitPerMinute"),
                MonthlyBudgetUsd = monthlyBudget,
                Calls30d = stats.Calls,
                Failed30d = stats.Failed,
                EstimatedCostUsd30d = Math.Round(stats.CostUsd, 4),
                EstimatedCostCny30d = Math.Round(stats.CostCny, 4),
                LastUsedAt = lastUsedAt.ToIso(),
                ExpiresAt = expiresAt.ToIso(),
                CreatedAt = k.AsNullableUtcDateTime("CreatedAt").ToIso(),
                RiskFlags = riskFlags,
            };
        }).ToList();

        return new PlatformGovernanceResponseDto
        {
            TenantLimits = new PlatformTenantLimitDto
            {
                MonthlyBudgetUsd = tenant?.MonthlyBudgetUsd,
                BudgetReservationUsd = tenant?.BudgetReservationUsd,
                RateLimitPerMinute = tenant?.RateLimitPerMinute,
                SpentUsd30d = Math.Round(totalUsd30d, 4),
                SpentCny30d = Math.Round(totalCny30d, 4),
                Calls30d = totalCalls30d,
            },
            ProviderQuotas = providerQuotas,
            ServiceKeys = serviceKeyItems,
            TotalKeys = serviceKeyItems.Count,
            ActiveKeys = serviceKeyItems.Count(k => k.Enabled),
            HighRiskKeys = serviceKeyItems.Count(k => k.RiskFlags.Any(f => f is "wildcard_scope" or "high_spend" or "over_budget")),
            GeneratedAt = nowUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
        };
    }

    public static async Task<TeamGovernanceResponseDto> BuildTeamGovernanceAsync(
        IMongoDatabase gatewayDb,
        string tenantId,
        IReadOnlyList<string>? allowedTeamIds,
        CancellationToken ct)
    {
        var nowUtc = DateTime.UtcNow;
        var from30d = nowUtc.AddDays(-30);
        var fb = Builders<BsonDocument>.Filter;

        var teamsCol = gatewayDb.GetCollection<LlmGwTeam>("llmgw_teams");
        var membershipsCol = gatewayDb.GetCollection<LlmGwMembership>("llmgw_memberships");
        var budgetsCol = gatewayDb.GetCollection<BsonDocument>(TeamBudgetsCollection);
        var keysCol = gatewayDb.GetCollection<BsonDocument>("llmgw_service_keys");
        var reqsCol = gatewayDb.GetCollection<BsonDocument>(TeamKeyRequestsCollection);
        var logsCol = gatewayDb.GetCollection<BsonDocument>("llmrequestlogs");

        var allTeams = await teamsCol.Find(t => t.TenantId == tenantId && t.Status == "active").ToListAsync(ct);
        var visibleTeams = allowedTeamIds is null
            ? allTeams
            : allTeams.Where(t => allowedTeamIds.Contains(t.Id, StringComparer.Ordinal)).ToList();
        var visibleTeamIdSet = visibleTeams.Select(t => t.Id).ToHashSet(StringComparer.Ordinal);

        var memberships = await membershipsCol.Find(m => m.TenantId == tenantId && m.Status == "active").ToListAsync(ct);
        var budgetDocs = await budgetsCol.Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var budgetByTeam = budgetDocs.ToDictionary(b => b.GetStringOrEmpty("TeamId"), StringComparer.Ordinal);

        var keyDocs = await keysCol.Find(fb.Eq("TenantId", tenantId))
            .Project(Builders<BsonDocument>.Projection.Include("_id").Include("TeamId").Include("Enabled").Include("Scopes"))
            .ToListAsync(ct);

        var logAgg = await logsCol.Aggregate(new AggregateOptions { AllowDiskUse = true })
            .Match(fb.And(fb.Eq("TenantId", tenantId), fb.Gte("StartedAt", from30d), fb.Lte("StartedAt", nowUtc), fb.Ne("IsHealthProbe", true)))
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument("$ifNull", new BsonArray { "$TeamId", "" }) },
                { "Calls", new BsonDocument("$sum", 1) },
                { "Failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                { "CostUsd", new BsonDocument("$sum", new BsonDocument("$ifNull", new BsonArray { "$EstimatedCostUsd", 0 })) },
                { "CostCny", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$EstimatedCostCurrency", "CNY" }), new BsonDocument("$ifNull", new BsonArray { "$EstimatedCost", 0 }), 0 })) },
            })
            .ToListAsync(ct);
        var teamStats = logAgg
            .Where(r => !string.IsNullOrWhiteSpace(r.AsNullableString("_id")))
            .ToDictionary(
                r => r.AsNullableString("_id")!,
                r => (
                    Calls: r.AsNullableLong("Calls") ?? 0,
                    Failed: r.AsNullableLong("Failed") ?? 0,
                    Usd: r.AsNullableDecimal("CostUsd") ?? 0m,
                    Cny: r.AsNullableDecimal("CostCny") ?? 0m),
                StringComparer.Ordinal);

        var cards = visibleTeams.Select(team =>
        {
            budgetByTeam.TryGetValue(team.Id, out var bDoc);
            var monthlyBudget = bDoc?.AsNullableDecimal("MonthlyBudgetUsd");
            var rpm = bDoc?.AsNullableInt("RateLimitPerMinute");
            var stats = teamStats.GetValueOrDefault(team.Id);
            var tKeys = keyDocs.Where(k => string.Equals(k.AsNullableString("TeamId"), team.Id, StringComparison.Ordinal)).ToList();
            double? utilPct = monthlyBudget is > 0
                ? Math.Round((double)(stats.Usd * 100m / monthlyBudget.Value), 1)
                : null;

            return new TeamGovernanceCardDto
            {
                TeamId = team.Id,
                TeamName = team.Name,
                Status = team.Status,
                MemberCount = memberships.Count(m => m.TeamIds.Contains(team.Id, StringComparer.Ordinal)),
                KeyCount = tKeys.Count,
                ActiveKeyCount = tKeys.Count(k => k.AsNullableBool("Enabled") == true),
                McpKeyCount = tKeys.Count(k =>
                    k.AsNullableBool("Enabled") == true
                    && k.AsStringList("Scopes").Any(s => s is "mcp" or "mcp:read" or "mcp:write" or "*")),
                MonthlyBudgetUsd = monthlyBudget,
                RateLimitPerMinute = rpm,
                SpentUsd30d = Math.Round(stats.Usd, 4),
                SpentCny30d = Math.Round(stats.Cny, 4),
                Calls30d = stats.Calls,
                Failed30d = stats.Failed,
                UtilizationPercent = utilPct,
                UpdatedAt = bDoc?.AsNullableUtcDateTime("UpdatedAt").ToIso(),
            };
        }).OrderByDescending(c => c.SpentUsd30d).ThenBy(c => c.TeamName, StringComparer.OrdinalIgnoreCase).ToList();

        var reqDocs = await reqsCol.Find(fb.Eq("TenantId", tenantId))
            .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
            .Limit(100)
            .ToListAsync(ct);

        var keyRequests = reqDocs
            .Where(d => allowedTeamIds is null || visibleTeamIdSet.Contains(d.GetStringOrEmpty("TeamId")))
            .Select(MapKeyRequest)
            .ToList();

        return new TeamGovernanceResponseDto
        {
            Teams = cards,
            KeyRequests = keyRequests,
            PendingRequestCount = keyRequests.Count(r => r.Status == "pending"),
            McpEndpoint = new TeamMcpEndpointInfoDto(),
            GeneratedAt = nowUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
        };
    }

    public static async Task<(bool Ok, int StatusCode, string? ErrorCode, string? ErrorMessage, ReviewTeamKeyResponseDto? Result)>
        ReviewTeamKeyRequestAsync(
            IMongoDatabase gatewayDb,
            string tenantId,
            string? reviewerUserId,
            string? reviewerUsername,
            string requestId,
            string decision,
            string? note,
            int? overrideRpm,
            int? expiresInDays,
            string? remoteIp,
            string? userAgent,
            CancellationToken ct)
    {
        var reqsCol = gatewayDb.GetCollection<BsonDocument>(TeamKeyRequestsCollection);
        var fb = Builders<BsonDocument>.Filter;
        var existing = await reqsCol
            .Find(fb.And(fb.Eq("_id", requestId), fb.Eq("TenantId", tenantId)))
            .FirstOrDefaultAsync(ct);
        if (existing is null)
            return (false, 404, "REQUEST_NOT_FOUND", "未找到该团队密钥申请记录。", null);

        if (!string.Equals(existing.AsNullableString("Status"), "pending", StringComparison.OrdinalIgnoreCase))
            return (false, 409, "REQUEST_ALREADY_REVIEWED", "该申请已处理，不能重复审批。", null);

        var now = AuditHashChain.NormalizeToMillisecondUtc(DateTime.UtcNow);
        var targetStatus = decision == "approve" ? "approved" : "rejected";

        // 原子抢占 pending 状态，防止并发重复发 Key
        var claim = await reqsCol.FindOneAndUpdateAsync(
            fb.And(fb.Eq("_id", requestId), fb.Eq("TenantId", tenantId), fb.Eq("Status", "pending")),
            Builders<BsonDocument>.Update
                .Set("Status", targetStatus)
                .Set("ReviewedBy", reviewerUsername ?? "admin")
                .Set("ReviewedAt", now)
                .Set("ReviewNote", string.IsNullOrWhiteSpace(note) ? BsonNull.Value : (BsonValue)note.Trim())
                .Set("UpdatedAt", now),
            new FindOneAndUpdateOptions<BsonDocument> { ReturnDocument = ReturnDocument.After },
            ct);

        if (claim is null)
            return (false, 409, "REQUEST_ALREADY_REVIEWED", "该申请已被其他管理员处理。", null);

        var teamId = claim.GetStringOrEmpty("TeamId");
        var teamName = claim.AsNullableString("TeamName") ?? teamId;
        string? issuedKeyId = null;
        string? issuedKeyPrefix = null;
        string? issuedKeyPlaintext = null;

        if (decision == "approve")
        {
            var allowMcp = claim.AsNullableBool("AllowTeamMcp") ?? false;
            var monthlyBudget = claim.AsNullableDecimal("MonthlyBudgetUsd");
            var rpm = Math.Clamp(overrideRpm ?? claim.AsNullableInt("RateLimitPerMinute") ?? 60, 1, 100_000);
            var allowedModels = claim.AsStringList("AllowedModels");
            var appCallers = allowedModels.Count > 0
                ? allowedModels
                : new List<string> { "team.default::chat" };

            var scopes = allowMcp
                ? new List<string> { "invoke", "stream:invoke", "route:read", "readiness:read", "mcp" }
                : new List<string> { "invoke", "stream:invoke", "route:read" };

            var secretBytes = RandomNumberGenerator.GetBytes(32);
            issuedKeyPlaintext = "gwk_" + Convert.ToBase64String(secretBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
            issuedKeyPrefix = issuedKeyPlaintext[..Math.Min(issuedKeyPlaintext.Length, 12)];
            var keyHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(issuedKeyPlaintext))).ToLowerInvariant();
            issuedKeyId = Guid.NewGuid().ToString("N");
            var days = Math.Clamp(expiresInDays ?? 90, 1, 365);
            var expiresAt = now.AddDays(days);

            var keyDoc = new BsonDocument
            {
                { "_id", issuedKeyId },
                { "TenantId", tenantId },
                { "TeamId", teamId },
                { "Name", $"{teamName}-{(allowMcp ? "mcp-" : "")}{issuedKeyPrefix[^4..]}" },
                { "KeyPrefix", issuedKeyPrefix },
                { "KeyHash", keyHash },
                { "CreatedByUserId", claim.AsNullableString("RequesterUserId") ?? reviewerUserId ?? "" },
                { "CreatedByUsername", claim.AsNullableString("RequesterUsername") ?? reviewerUsername ?? "system" },
                { "ApprovedByUsername", reviewerUsername ?? "admin" },
                { "Enabled", true },
                { "SourceSystem", "external" },
                { "ClientCode", $"team-{Slugify(teamName)}" },
                { "Environment", "production" },
                { "Purpose", "external-platform" },
                { "AppCallerCodes", new BsonArray(appCallers) },
                { "IngressProtocols", new BsonArray(new[] { "openai-compatible", "gw-native" }) },
                { "Scopes", new BsonArray(scopes) },
                { "AllowedCidrs", new BsonArray() },
                { "RateLimitPerMinute", rpm },
                { "MonthlyBudgetUsd", monthlyBudget.HasValue ? new BsonDecimal128(monthlyBudget.Value) : BsonNull.Value },
                { "RotationState", "active" },
                { "IssuanceState", "issued" },
                { "ExpiresAt", expiresAt },
                { "CreatedAt", now },
                { "UpdatedAt", now },
            };

            await gatewayDb.GetCollection<BsonDocument>("llmgw_service_keys").InsertOneAsync(keyDoc, cancellationToken: ct);
            await gatewayDb.GetCollection<BsonDocument>("llmgw_service_key_directory").InsertOneAsync(new BsonDocument
            {
                { "_id", issuedKeyId },
                { "KeyHash", keyHash },
                { "TenantId", tenantId },
                { "ServiceKeyId", issuedKeyId },
                { "CreatedAt", now },
            }, cancellationToken: ct);

            claim = await reqsCol.FindOneAndUpdateAsync(
                fb.And(fb.Eq("_id", requestId), fb.Eq("TenantId", tenantId)),
                Builders<BsonDocument>.Update
                    .Set("IssuedKeyId", issuedKeyId)
                    .Set("IssuedKeyPrefix", issuedKeyPrefix)
                    .Set("UpdatedAt", now),
                new FindOneAndUpdateOptions<BsonDocument> { ReturnDocument = ReturnDocument.After },
                ct);
        }

        await AuditHashChain.WriteChainedAuditAsync(
            gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits"),
            tenantId,
            teamId,
            decision == "approve" ? "team_key_request.approve" : "team_key_request.reject",
            TeamKeyRequestsCollection,
            requestId,
            $"{teamName} 密钥申请{(decision == "approve" ? "批准" : "驳回")}",
            reviewerUserId,
            reviewerUsername,
            true,
            note,
            new BsonDocument
            {
                { "decision", decision },
                { "teamId", teamId },
                { "issuedKeyId", issuedKeyId is null ? BsonNull.Value : issuedKeyId },
                { "issuedKeyPrefix", issuedKeyPrefix is null ? BsonNull.Value : issuedKeyPrefix },
            },
            remoteIp,
            userAgent,
            ct);

        return (true, 200, null, null, new ReviewTeamKeyResponseDto
        {
            Request = MapKeyRequest(claim!),
            IssuedKeyId = issuedKeyId,
            IssuedKeyPrefix = issuedKeyPrefix,
            IssuedKeyPlaintext = issuedKeyPlaintext,
            Message = decision == "approve"
                ? "已批准并签发受限团队密钥，明文仅展示这一次，请立即复制交付。"
                : "已驳回该团队密钥申请并写入审计链。",
        });
    }

    public static List<string> ComputeKeyRiskFlags(
        bool enabled,
        IReadOnlyList<string> scopes,
        IReadOnlyList<string> appCallerCodes,
        DateTime? expiresAtUtc,
        DateTime? lastUsedAtUtc,
        decimal costUsd30d,
        decimal? monthlyBudgetUsd,
        DateTime nowUtc)
    {
        var flags = new List<string>();
        if (!enabled) return flags;

        if (scopes.Contains("*", StringComparer.Ordinal) || appCallerCodes.Contains("*", StringComparer.Ordinal))
            flags.Add("wildcard_scope");
        if (scopes.Any(s => s is "mcp" or "mcp:write"))
            flags.Add("key_mcp_enabled");
        if (monthlyBudgetUsd is > 0 && costUsd30d > monthlyBudgetUsd.Value)
            flags.Add("over_budget");
        else if (costUsd30d >= 100m)
            flags.Add("high_spend");
        if (expiresAtUtc is null)
            flags.Add("no_expiry");
        else if ((expiresAtUtc.Value - nowUtc).TotalDays <= 14)
            flags.Add("expiring_soon");
        if (lastUsedAtUtc is null || (nowUtc - lastUsedAtUtc.Value).TotalDays > 30)
            flags.Add("unused_30d");

        return flags;
    }

    private static TeamKeyRequestDto MapKeyRequest(BsonDocument d) => new()
    {
        Id = d.GetStringOrEmpty("_id"),
        TeamId = d.GetStringOrEmpty("TeamId"),
        TeamName = d.AsNullableString("TeamName") ?? d.GetStringOrEmpty("TeamId"),
        RequesterUsername = d.AsNullableString("RequesterUsername") ?? "unknown",
        Purpose = d.AsNullableString("Purpose") ?? string.Empty,
        MonthlyBudgetUsd = d.AsNullableDecimal("MonthlyBudgetUsd"),
        RateLimitPerMinute = d.AsNullableInt("RateLimitPerMinute") ?? 60,
        AllowedModels = d.AsStringList("AllowedModels"),
        AllowTeamMcp = d.AsNullableBool("AllowTeamMcp") ?? false,
        Status = d.AsNullableString("Status") ?? "pending",
        ReviewedBy = d.AsNullableString("ReviewedBy"),
        ReviewedAt = d.AsNullableUtcDateTime("ReviewedAt").ToIso(),
        ReviewNote = d.AsNullableString("ReviewNote"),
        IssuedKeyId = d.AsNullableString("IssuedKeyId"),
        IssuedKeyPrefix = d.AsNullableString("IssuedKeyPrefix"),
        CreatedAt = d.AsNullableUtcDateTime("CreatedAt").ToIso() ?? string.Empty,
    };

    private static string Slugify(string raw)
    {
        var sb = new StringBuilder();
        foreach (var ch in raw.ToLowerInvariant())
        {
            if (ch is >= 'a' and <= 'z' || ch is >= '0' and <= '9') sb.Append(ch);
            else if (sb.Length > 0 && sb[^1] != '-') sb.Append('-');
        }
        var slug = sb.ToString().Trim('-');
        return slug.Length >= 2 ? slug[..Math.Min(slug.Length, 24)] : "team";
    }

    private static async Task<T?> ReadJsonAsync<T>(HttpContext http, JsonSerializerOptions options)
    {
        if (http.Request.ContentLength is 0) return default;
        using var reader = new StreamReader(http.Request.Body, leaveOpen: true);
        var raw = await reader.ReadToEndAsync(http.RequestAborted);
        if (string.IsNullOrWhiteSpace(raw)) return default;
        try { return JsonSerializer.Deserialize<T>(raw, options); }
        catch { return default; }
    }
}
