using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.LogicalModels;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;

namespace PrdAgent.LlmGw.Lifecycle;

// ── DTO ─────────────────────────────────────────────────────────────────

public sealed class DeletePreviewBlockerDto
{
    public string Code { get; set; } = string.Empty;
    public string Category { get; set; } = string.Empty;
    public string Title { get; set; } = string.Empty;
    public int Count { get; set; }
    public List<string> Items { get; set; } = new();
    public bool AutoDetachable { get; set; }
    public bool RequiresReplacement { get; set; }
    public bool HardBlocked { get; set; }
}

public sealed class DeleteReplacementCandidateDto
{
    public string Id { get; set; } = string.Empty;
    public string PublicId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string ModelType { get; set; } = string.Empty;
    public string CatalogTier { get; set; } = string.Empty;
}

public sealed class DeletePreviewResultDto
{
    public string EntityType { get; set; } = string.Empty;
    public string Id { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string Subtitle { get; set; } = string.Empty;
    public string? ModelType { get; set; }
    public bool CanDirectDelete { get; set; }
    public bool CanOneClickUnbind { get; set; }
    public bool HardBlocked { get; set; }
    public List<DeletePreviewBlockerDto> Blockers { get; set; } = new();
    public List<DeleteReplacementCandidateDto> ReplacementCandidates { get; set; } = new();
}

public sealed class UnbindAndDeleteRequestDto
{
    public string? EntityType { get; set; }
    public string? Id { get; set; }
    public string? ReplacementLogicalModelId { get; set; }
    public bool DetachAll { get; set; } = true;
    public bool ForceDisable { get; set; } = true;
}

public sealed class UnbindAndDeleteResultDto
{
    public bool Deleted { get; set; }
    public string EntityType { get; set; } = string.Empty;
    public string Id { get; set; } = string.Empty;
    public string? ReplacementLogicalModelId { get; set; }
    public List<string> DetachedSummary { get; set; } = new();
}

public sealed class DisabledOfferingCandidateDto
{
    public string OfferingId { get; set; } = string.Empty;
    public string LogicalModelId { get; set; } = string.Empty;
    public string LogicalModelName { get; set; } = string.Empty;
    public string LogicalModelPublicId { get; set; } = string.Empty;
    public string TargetKind { get; set; } = "model";
    public string TargetId { get; set; } = string.Empty;
    public string TargetName { get; set; } = string.Empty;
    public string? ProviderName { get; set; }
    public string? UpstreamModelId { get; set; }
    public bool HasUsableAlternative { get; set; }
    public bool HasInFlightJobs { get; set; }
    public bool Safe { get; set; }
    public string Reason { get; set; } = string.Empty;
}

public sealed class DisabledModelCandidateDto
{
    public string ModelId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string ModelName { get; set; } = string.Empty;
    public string? PlatformId { get; set; }
    public string? PlatformName { get; set; }
    public int OfferingCount { get; set; }
    public int PoolCount { get; set; }
    public bool Unreferenced { get; set; }
    public bool HasInFlightJobs { get; set; }
    public bool Safe { get; set; }
    public string Reason { get; set; } = string.Empty;
}

public sealed class CleanupDisabledSummaryDto
{
    public int TotalDisabledOfferings { get; set; }
    public int SafeOfferingCount { get; set; }
    public int TotalDisabledModels { get; set; }
    public int UnreferencedModelCount { get; set; }
    public int SafeModelCount { get; set; }
}

public sealed class CleanupDisabledPreviewDto
{
    public string Scope { get; set; } = "all";
    public List<DisabledOfferingCandidateDto> Offerings { get; set; } = new();
    public List<DisabledModelCandidateDto> Models { get; set; } = new();
    public CleanupDisabledSummaryDto Summary { get; set; } = new();
}

public sealed class CleanupDisabledRequestDto
{
    public string? Scope { get; set; }
    public List<string>? OfferingIds { get; set; }
    public List<string>? ModelIds { get; set; }
    public bool IncludeAllDisabled { get; set; }
    public bool UnbindReferencedModels { get; set; } = true;
}

public sealed class CleanupDisabledResultDto
{
    public int DeletedOfferings { get; set; }
    public int DeletedModels { get; set; }
    public int DetachedOfferings { get; set; }
    public int DetachedPoolRefs { get; set; }
    public List<string> Skipped { get; set; } = new();
    public string Message { get; set; } = string.Empty;
}

// ── 纯判据策略（供单元测试直接断言，不依赖 MongoDB）─────────────────────

public static class OneClickUnbindDeletePolicy
{
    public const string EntityLogicalModel = "logical_model";
    public const string EntityOffering = "offering";
    public const string EntityModel = "model";
    public const string EntityPlatform = "platform";
    public const string EntityExchange = "exchange";
    public const string EntityServiceKey = "service_key";
    public const string EntityTeam = "team";

    public static readonly IReadOnlySet<string> SupportedEntityTypes = new HashSet<string>(StringComparer.Ordinal)
    {
        EntityLogicalModel,
        EntityOffering,
        EntityModel,
        EntityPlatform,
        EntityExchange,
        EntityServiceKey,
        EntityTeam,
    };

    public static string NormalizeEntityType(string? raw)
        => (raw ?? string.Empty).Trim().ToLowerInvariant();

    public static string RequiredPermissionFor(string entityType)
        => entityType switch
        {
            EntityServiceKey => LlmGwPermissions.ServiceKeyWrite,
            EntityTeam => LlmGwPermissions.OrganizationWrite,
            _ => LlmGwPermissions.ConfigWrite,
        };

    public static DeletePreviewResultDto FinalizePreview(
        string entityType,
        string id,
        string name,
        string subtitle,
        string? modelType,
        List<DeletePreviewBlockerDto> blockers,
        List<DeleteReplacementCandidateDto>? replacementCandidates = null)
    {
        var hasHardBlocked = blockers.Any(b => b.HardBlocked);
        var hasAny = blockers.Count > 0;
        return new DeletePreviewResultDto
        {
            EntityType = entityType,
            Id = id,
            Name = name,
            Subtitle = subtitle,
            ModelType = modelType,
            CanDirectDelete = !hasAny,
            CanOneClickUnbind = hasAny && !hasHardBlocked && blockers.All(b => b.AutoDetachable),
            HardBlocked = hasHardBlocked,
            Blockers = blockers,
            ReplacementCandidates = replacementCandidates ?? new(),
        };
    }

    public static bool IsManagedAppendOnlyPool(BsonDocument pool)
        => pool.AsNullableBool("ManagedByRegistry") == true
           && pool.AsNullableBool("AppendOnly") == true
           && string.Equals(pool.AsNullableString("PoolRole"), "default", StringComparison.OrdinalIgnoreCase);

    public static bool PoolMemberMatchesModel(BsonDocument member, BsonDocument modelDoc)
    {
        var platformId = modelDoc.GetStringOrEmpty("PlatformId");
        if (!string.Equals(member.GetStringOrEmpty("PlatformId"), platformId, StringComparison.Ordinal))
            return false;
        var memberModelId = member.GetStringOrEmpty("ModelId");
        if (string.IsNullOrWhiteSpace(memberModelId)) return false;
        return string.Equals(memberModelId, modelDoc.GetStringOrEmpty("_id"), StringComparison.Ordinal)
            || string.Equals(memberModelId, modelDoc.AsNullableString("ModelName"), StringComparison.Ordinal)
            || string.Equals(memberModelId, modelDoc.AsNullableString("Name"), StringComparison.Ordinal);
    }

    public static bool ExchangeSupportsModel(BsonDocument exchange, string modelId)
    {
        if (string.IsNullOrWhiteSpace(modelId)) return false;
        var trimmed = modelId.Trim();
        if (exchange.TryGetValue("Models", out var mv) && mv.IsBsonArray)
        {
            foreach (var item in mv.AsBsonArray)
            {
                if (item.IsBsonDocument
                    && string.Equals(item.AsBsonDocument.AsNullableString("ModelId")?.Trim(), trimmed, StringComparison.OrdinalIgnoreCase))
                    return true;
            }
        }
        if (exchange.TryGetValue("ModelAliases", out var av) && av.IsBsonArray)
        {
            foreach (var item in av.AsBsonArray)
            {
                if (item.IsString && string.Equals(item.AsString.Trim(), trimmed, StringComparison.OrdinalIgnoreCase))
                    return true;
            }
        }
        var legacy = exchange.AsNullableString("ModelAlias")?.Trim();
        return !string.IsNullOrWhiteSpace(legacy)
            && string.Equals(legacy, trimmed, StringComparison.OrdinalIgnoreCase);
    }

    public static bool PoolReferencesExchange(BsonDocument pool, BsonDocument exchange)
    {
        var exchangeId = exchange.GetStringOrEmpty("_id");
        if (!pool.TryGetValue("Models", out var mv) || !mv.IsBsonArray) return false;
        return mv.AsBsonArray
            .Where(x => x.IsBsonDocument)
            .Select(x => x.AsBsonDocument)
            .Any(m =>
            {
                var pid = m.GetStringOrEmpty("PlatformId");
                if (string.Equals(pid, exchangeId, StringComparison.Ordinal)) return true;
                return string.Equals(pid, "__exchange__", StringComparison.Ordinal)
                    && ExchangeSupportsModel(exchange, m.GetStringOrEmpty("ModelId"));
            });
    }

    public static string NormalizeCleanupScope(string? raw)
    {
        var s = (raw ?? "all").Trim().ToLowerInvariant();
        return s is "offerings" or "models" or "all" ? s : "all";
    }
}

// ── 端点注册 ─────────────────────────────────────────────────────────────

public static class OneClickUnbindDeleteEndpoints
{
    public static void MapOneClickUnbindDeleteEndpoints(
        this WebApplication app,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        JsonSerializerOptions jsonOptions,
        string internalTenantId)
    {
        var gwLogicalModels = gatewayDatabase.GetCollection<BsonDocument>("llmgw_logical_models");
        var gwModelOfferings = gatewayDatabase.GetCollection<BsonDocument>("llmgw_model_offerings");
        var gwModels = gatewayDatabase.GetCollection<BsonDocument>("llmgw_models");
        var gwPlatforms = gatewayDatabase.GetCollection<BsonDocument>("llmgw_platforms");
        var gwModelExchanges = gatewayDatabase.GetCollection<BsonDocument>("llmgw_model_exchanges");
        var gwModelPools = gatewayDatabase.GetCollection<BsonDocument>("llmgw_model_pools");
        var serviceKeys = gatewayDatabase.GetCollection<BsonDocument>("llmgw_service_keys");
        var serviceKeyDirectory = gatewayDatabase.GetCollection<BsonDocument>("llmgw_service_key_directory");
        var teams = gatewayDatabase.GetCollection<BsonDocument>("llmgw_teams");
        var memberships = gatewayDatabase.GetCollection<BsonDocument>("llmgw_memberships");
        var gwUsers = gatewayDatabase.GetCollection<BsonDocument>("llmgw_console_users");
        var gwAppCallers = gatewayDatabase.GetCollection<BsonDocument>("llmgw_app_callers");
        var audits = gatewayDatabase.GetCollection<BsonDocument>("llmgw_operation_audits");

        var mapModels = mapDatabase.GetCollection<BsonDocument>("llmmodels");
        var mapPlatforms = mapDatabase.GetCollection<BsonDocument>("llmplatforms");
        var mapModelGroups = mapDatabase.GetCollection<BsonDocument>("model_groups");
        var videoGenRuns = mapDatabase.GetCollection<BsonDocument>(OfferingReferencePolicy.VideoRunCollectionName);
        var directVideoJobs = mapDatabase.GetCollection<BsonDocument>(OfferingReferencePolicy.DirectVideoOwnershipCollectionName);
        var mapImageGenRuns = mapDatabase.GetCollection<BsonDocument>(MapLogicalModelReferencePolicy.ImageRunsCollectionName);
        var mapAppSettings = mapDatabase.GetCollection<BsonDocument>(MapLogicalModelReferencePolicy.AppSettingsCollectionName);
        var mapAgentApiKeys = mapDatabase.GetCollection<BsonDocument>(MapLogicalModelReferencePolicy.AgentApiKeysCollectionName);

        static IResult JsonOk<T>(T data, JsonSerializerOptions json, int status = 200)
            => Results.Json(ApiEnvelope<T>.Ok(data), json, statusCode: status);

        static IResult JsonFail(string code, string message, JsonSerializerOptions json, int status)
            => Results.Json(ApiEnvelope<object>.Fail(code, message), json, statusCode: status);

        static bool HasEntityPermission(HttpContext http, string entityType)
            => !http.User.HasClaim(c => c.Type == "mcp" && c.Value == "1")
               && TenantAccess.HasPermission(http.User, OneClickUnbindDeletePolicy.RequiredPermissionFor(entityType));

        static List<string> ReadStringList(BsonDocument doc, string field)
        {
            if (!doc.TryGetValue(field, out var val) || !val.IsBsonArray) return new();
            return val.AsBsonArray
                .Where(x => x.IsString && !string.IsNullOrWhiteSpace(x.AsString))
                .Select(x => x.AsString.Trim())
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToList();
        }

        static string GetClientIp(HttpContext http)
        {
            var forwarded = http.Request.Headers["X-Forwarded-For"].FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(forwarded))
                return forwarded.Split(',')[0].Trim();
            return http.Connection.RemoteIpAddress?.ToString() ?? string.Empty;
        }

        async Task<string> BeginAuditAsync(
            HttpContext http,
            string action,
            string targetType,
            string targetId,
            string targetName,
            BsonDocument changes)
        {
            var access = TenantAccess.GetRequired(http);
            var auditId = Guid.NewGuid().ToString("N");
            await audits.InsertOneAsync(new BsonDocument
            {
                { "_id", auditId },
                { "TenantId", access.TenantId },
                { "TeamId", access.TeamIds.Count == 1 ? (BsonValue)access.TeamIds[0] : BsonNull.Value },
                { "Action", action },
                { "TargetType", targetType },
                { "TargetId", targetId },
                { "TargetName", targetName },
                { "ActorUserId", access.UserId },
                { "ActorUsername", access.Username },
                { "State", "pending" },
                { "Success", false },
                { "Reason", BsonNull.Value },
                { "Changes", changes },
                { "RemoteIp", GetClientIp(http) },
                { "UserAgent", http.Request.Headers.UserAgent.ToString() },
                { "CreatedAt", DateTime.UtcNow },
            });
            return auditId;
        }

        async Task FinishAuditAsync(string tenantId, string auditId, bool success, string? reason, BsonDocument? extra = null)
        {
            try
            {
                var u = Builders<BsonDocument>.Update
                    .Set("State", success ? "completed" : "failed")
                    .Set("Success", success)
                    .Set("Reason", reason is null ? BsonNull.Value : (BsonValue)reason)
                    .Set("CompletedAt", DateTime.UtcNow);
                if (extra is not null)
                    u = u.Set("Changes.Result", extra);
                await audits.UpdateOneAsync(
                    Builders<BsonDocument>.Filter.And(
                        Builders<BsonDocument>.Filter.Eq("_id", auditId),
                        Builders<BsonDocument>.Filter.Eq("TenantId", tenantId)),
                    u,
                    cancellationToken: CancellationToken.None);
            }
            catch
            {
                // 审计收口失败不应掩盖已完成的主结果；pending 记录保留待人工巡检。
            }
        }

        async Task<(long VideoRuns, long DirectJobs, long ImageRuns)> CountInFlightForOfferingsAsync(
            IReadOnlyCollection<string> offeringIds,
            string? publicId,
            bool isInternal)
        {
            var videoFilter = OfferingReferencePolicy.BuildInFlightVideoRunFilter(offeringIds);
            var directFilter = OfferingReferencePolicy.BuildLiveDirectVideoJobFilter(offeringIds, DateTime.UtcNow);
            var videoCount = videoFilter is null ? 0 : await videoGenRuns.CountDocumentsAsync(videoFilter);
            var directCount = directFilter is null ? 0 : await directVideoJobs.CountDocumentsAsync(directFilter);
            long imageCount = 0;
            if (isInternal && !string.IsNullOrWhiteSpace(publicId))
            {
                imageCount = await mapImageGenRuns.CountDocumentsAsync(
                    MapLogicalModelReferencePolicy.BuildInFlightImageRunFilter(publicId.Trim()));
            }
            return (videoCount, directCount, imageCount);
        }

        async Task<DeletePreviewResultDto?> BuildPreviewAsync(HttpContext http, string entityType, string id, CancellationToken ct)
        {
            var access = TenantAccess.GetRequired(http);
            var tenantId = access.TenantId;
            var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
            var fb = Builders<BsonDocument>.Filter;
            var tenantFilter = TenantAccess.Filter(http);
            var blockers = new List<DeletePreviewBlockerDto>();

            switch (entityType)
            {
                case OneClickUnbindDeletePolicy.EntityLogicalModel:
                {
                    var doc = await gwLogicalModels.Find(TenantAccess.Filter(http, fb.Eq("_id", id))).FirstOrDefaultAsync(ct);
                    if (doc is null) return null;
                    var publicId = doc.AsNullableString("PublicId")?.Trim() ?? string.Empty;
                    var modelType = doc.AsNullableString("ModelType") ?? "chat";
                    var name = doc.AsNullableString("Name") ?? publicId;

                    if (doc.AsNullableBool("IsDefaultForType") == true)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "IS_DEFAULT_FOR_TYPE",
                            Category = "routing",
                            Title = $"当前「{modelType}」用途默认模型",
                            Count = 1,
                            Items = new() { $"{modelType} 用途默认" },
                            AutoDetachable = true,
                            RequiresReplacement = true,
                        });
                    }

                    var claims = ReadStringList(doc, "DefaultForAppCallerCodes");
                    if (claims.Count > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "CALLER_CLAIMS",
                            Category = "routing",
                            Title = "认领的业务调用方",
                            Count = claims.Count,
                            Items = claims.Take(20).ToList(),
                            AutoDetachable = true,
                            RequiresReplacement = true,
                        });
                    }

                    var offerings = await gwModelOfferings
                        .Find(TenantAccess.Filter(http, fb.Eq("LogicalModelId", id)))
                        .ToListAsync(ct);
                    if (offerings.Count > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "CHILD_OFFERINGS",
                            Category = "offering",
                            Title = "关联上游线路",
                            Count = offerings.Count,
                            Items = offerings.Take(20).Select(o =>
                                o.AsNullableString("UpstreamModelId")
                                ?? o.AsNullableString("TargetId")
                                ?? o.GetStringOrEmpty("_id")).ToList(),
                            AutoDetachable = true,
                        });
                    }

                    if (isInternal)
                    {
                        foreach (var q in MapLogicalModelReferencePolicy.BuildBusinessLogicalModelQueries(id, publicId))
                        {
                            var cnt = await mapDatabase.GetCollection<BsonDocument>(q.CollectionName).CountDocumentsAsync(q.Filter, cancellationToken: ct);
                            if (cnt > 0)
                            {
                                blockers.Add(new DeletePreviewBlockerDto
                                {
                                    Code = $"MAP_BUSINESS_{q.CollectionName.ToUpperInvariant()}",
                                    Category = "map_reference",
                                    Title = $"MAP 业务引用（{q.Usage}）",
                                    Count = (int)cnt,
                                    Items = new() { $"{q.Usage} {cnt} 项" },
                                    AutoDetachable = true,
                                    RequiresReplacement = true,
                                });
                            }
                        }

                        if (!string.IsNullOrWhiteSpace(publicId))
                        {
                            var vpCount = await mapAppSettings.CountDocumentsAsync(
                                MapLogicalModelReferencePolicy.BuildVisualPolicyFilter(publicId), cancellationToken: ct);
                            if (vpCount > 0)
                            {
                                blockers.Add(new DeletePreviewBlockerDto
                                {
                                    Code = "MAP_VISUAL_POLICY",
                                    Category = "map_reference",
                                    Title = "MAP 视觉创作开放策略",
                                    Count = (int)vpCount,
                                    Items = new() { $"appsettings.VisualModelPolicy（{publicId}）" },
                                    AutoDetachable = true,
                                    RequiresReplacement = true,
                                });
                            }

                            var akCount = await mapAgentApiKeys.CountDocumentsAsync(
                                MapLogicalModelReferencePolicy.BuildAgentApiKeyReferenceFilter(publicId), cancellationToken: ct);
                            if (akCount > 0)
                            {
                                blockers.Add(new DeletePreviewBlockerDto
                                {
                                    Code = "MAP_AGENT_API_KEYS",
                                    Category = "map_reference",
                                    Title = "MAP 智能体模型绑定密钥",
                                    Count = (int)akCount,
                                    Items = new() { $"{akCount} 把绑定密钥" },
                                    AutoDetachable = true,
                                    RequiresReplacement = true,
                                });
                            }
                        }
                    }

                    var offeringIds = offerings.Select(x => x.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToList();
                    var (videoCnt, directCnt, imageCnt) = await CountInFlightForOfferingsAsync(offeringIds, publicId, isInternal);
                    if (imageCnt > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "INFLIGHT_IMAGE_RUNS",
                            Category = "inflight",
                            Title = "运行中的生图任务",
                            Count = (int)imageCnt,
                            Items = new() { $"{imageCnt} 个未终结生图任务，请等待完成或取消" },
                            AutoDetachable = false,
                            HardBlocked = true,
                        });
                    }
                    if (videoCnt > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "INFLIGHT_VIDEO_RUNS",
                            Category = "inflight",
                            Title = "运行中的视频任务",
                            Count = (int)videoCnt,
                            Items = new() { $"{videoCnt} 个未完成视频任务，删除会导致轮询失败" },
                            AutoDetachable = false,
                            HardBlocked = true,
                        });
                    }
                    if (directCnt > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "LIVE_DIRECT_VIDEO_JOBS",
                            Category = "inflight",
                            Title = "保留期内的直连视频任务",
                            Count = (int)directCnt,
                            Items = new() { $"{directCnt} 个直连视频任务仍在 7 天保留期内" },
                            AutoDetachable = false,
                            HardBlocked = true,
                        });
                    }

                    var replacements = await gwLogicalModels
                        .Find(TenantAccess.Filter(http, fb.And(
                            fb.Ne("_id", id),
                            fb.Eq("ModelType", modelType),
                            fb.Ne("Enabled", false))))
                        .ToListAsync(ct);
                    var candidateDtos = replacements
                        .OrderByDescending(r => r.AsNullableBool("IsDefaultForType") == true)
                        .ThenBy(r => r.AsNullableInt("DisplayOrder") ?? 100)
                        .ThenBy(r => r.GetStringOrEmpty("PublicId"), StringComparer.OrdinalIgnoreCase)
                        .Take(50)
                        .Select(r => new DeleteReplacementCandidateDto
                        {
                            Id = r.GetStringOrEmpty("_id"),
                            PublicId = r.GetStringOrEmpty("PublicId"),
                            Name = r.AsNullableString("Name") ?? r.GetStringOrEmpty("PublicId"),
                            ModelType = r.GetStringOrEmpty("ModelType"),
                            CatalogTier = r.AsNullableString("CatalogTier") ?? "pinned_model",
                        }).ToList();

                    return OneClickUnbindDeletePolicy.FinalizePreview(
                        entityType, id, name, publicId, modelType, blockers, candidateDtos);
                }

                case OneClickUnbindDeletePolicy.EntityOffering:
                {
                    var offering = await gwModelOfferings.Find(TenantAccess.Filter(http, fb.Eq("_id", id))).FirstOrDefaultAsync(ct);
                    if (offering is null) return null;
                    var logicalId = offering.GetStringOrEmpty("LogicalModelId");
                    var logical = await gwLogicalModels.Find(TenantAccess.Filter(http, fb.Eq("_id", logicalId))).FirstOrDefaultAsync(ct);
                    if (logical is null) return null;
                    var publicId = logical.GetStringOrEmpty("PublicId");
                    var displayName = offering.AsNullableString("UpstreamModelId") ?? offering.GetStringOrEmpty("TargetId");

                    if (offering.AsNullableBool("Enabled") != false)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "OFFERING_ENABLED",
                            Category = "status",
                            Title = "线路当前处于启用状态",
                            Count = 1,
                            Items = new() { "一键删除将自动先停用该线路再移除" },
                            AutoDetachable = true,
                        });
                    }

                    var siblingOfferings = await gwModelOfferings
                        .Find(TenantAccess.Filter(http, fb.Eq("LogicalModelId", logicalId)))
                        .ToListAsync(ct);
                    var modelDocs = await gwModels.Find(tenantFilter).ToListAsync(ct);
                    var platformDocs = await gwPlatforms.Find(tenantFilter).ToListAsync(ct);
                    var exchangeDocs = await gwModelExchanges.Find(tenantFilter).ToListAsync(ct);
                    var hasAlt = OfferingRemovalPolicy.HasUsableAlternative(id, siblingOfferings, modelDocs, platformDocs, exchangeDocs);
                    var refByMap = isInternal && !string.IsNullOrWhiteSpace(publicId) && (
                        await mapAppSettings.CountDocumentsAsync(MapLogicalModelReferencePolicy.BuildVisualPolicyFilter(publicId), cancellationToken: ct) > 0
                        || await mapAgentApiKeys.CountDocumentsAsync(MapLogicalModelReferencePolicy.BuildAgentApiKeyReferenceFilter(publicId), cancellationToken: ct) > 0);
                    if (OfferingRemovalPolicy.EvaluateDeactivation(logical, hasAlt, refByMap) is not null)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "OFFERING_LAST_USABLE_ROUTE",
                            Category = "protection",
                            Title = $"公开模型「{logical.AsNullableString("Name") ?? publicId}」唯一可用线路保护",
                            Count = 1,
                            Items = new() { "移除后该公开模型将暂时无可用线路，确认风险后可强制停用并删除" },
                            AutoDetachable = true,
                        });
                    }

                    var (videoCnt, directCnt, imageCnt) = await CountInFlightForOfferingsAsync([id], publicId, isInternal);
                    if (videoCnt > 0 || directCnt > 0 || imageCnt > 0)
                    {
                        var items = new List<string>();
                        if (videoCnt > 0) items.Add($"{videoCnt} 个未完成视频任务");
                        if (directCnt > 0) items.Add($"{directCnt} 个保留期内直连视频任务");
                        if (imageCnt > 0) items.Add($"{imageCnt} 个未终结生图任务");
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "OFFERING_INFLIGHT_JOBS",
                            Category = "inflight",
                            Title = "存在运行中或保留期内的在途任务",
                            Count = (int)(videoCnt + directCnt + imageCnt),
                            Items = items,
                            AutoDetachable = false,
                            HardBlocked = true,
                        });
                    }

                    return OneClickUnbindDeletePolicy.FinalizePreview(
                        entityType, id, displayName, $"所属公开模型：{logical.AsNullableString("Name") ?? publicId}", logical.AsNullableString("ModelType"), blockers);
                }

                case OneClickUnbindDeletePolicy.EntityModel:
                {
                    var doc = await gwModels.Find(TenantAccess.Filter(http, fb.Eq("_id", id))).FirstOrDefaultAsync(ct);
                    if (doc is null && isInternal)
                        doc = await mapModels.Find(fb.Eq("_id", id)).FirstOrDefaultAsync(ct);
                    if (doc is null) return null;

                    var modelName = doc.AsNullableString("ModelName") ?? id;
                    var displayName = doc.AsNullableString("Name") ?? modelName;
                    var platformId = doc.GetStringOrEmpty("PlatformId");

                    var poolCandidates = await gwModelPools.Find(TenantAccess.Filter(http,
                        fb.ElemMatch<BsonDocument>("Models", fb.Eq("PlatformId", platformId)))).ToListAsync(ct);
                    if (isInternal)
                        poolCandidates.AddRange(await mapModelGroups.Find(
                            fb.ElemMatch<BsonDocument>("Models", fb.Eq("PlatformId", platformId))).ToListAsync(ct));
                    var matchedPools = poolCandidates
                        .Where(p => !OneClickUnbindDeletePolicy.IsManagedAppendOnlyPool(p)
                            && p.TryGetValue("Models", out var mv) && mv.IsBsonArray
                            && mv.AsBsonArray.Where(x => x.IsBsonDocument).Any(x => OneClickUnbindDeletePolicy.PoolMemberMatchesModel(x.AsBsonDocument, doc)))
                        .Select(p => p.AsNullableString("Name") ?? p.GetStringOrEmpty("_id"))
                        .Distinct(StringComparer.Ordinal)
                        .ToList();
                    if (matchedPools.Count > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "MODEL_POOL_MEMBERS",
                            Category = "pool",
                            Title = "被模型池引用为成员",
                            Count = matchedPools.Count,
                            Items = matchedPools.Take(20).ToList(),
                            AutoDetachable = true,
                        });
                    }

                    var kindFilter = fb.Or(fb.Eq("TargetKind", "model"), fb.Exists("TargetKind", false), fb.Eq("TargetKind", BsonNull.Value));
                    var offerings = await gwModelOfferings.Find(TenantAccess.Filter(http,
                        fb.And(kindFilter, fb.Eq("TargetId", id)))).ToListAsync(ct);
                    if (offerings.Count > 0)
                    {
                        var logicalIds = offerings.Select(o => o.GetStringOrEmpty("LogicalModelId")).Distinct(StringComparer.Ordinal).ToList();
                        var logicalMap = (await gwLogicalModels.Find(TenantAccess.Filter(http, fb.In("_id", logicalIds))).ToListAsync(ct))
                            .ToDictionary(x => x.GetStringOrEmpty("_id"), x => x.AsNullableString("Name") ?? x.AsNullableString("PublicId") ?? x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "MODEL_OFFERING_REFS",
                            Category = "offering",
                            Title = "被公开模型线路引用",
                            Count = offerings.Count,
                            Items = offerings.Take(20).Select(o =>
                            {
                                var lid = o.GetStringOrEmpty("LogicalModelId");
                                return logicalMap.TryGetValue(lid, out var ln) ? ln : lid;
                            }).Distinct(StringComparer.Ordinal).ToList(),
                            AutoDetachable = true,
                        });

                        var offIds = offerings.Select(o => o.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToList();
                        var (videoCnt, directCnt, _) = await CountInFlightForOfferingsAsync(offIds, null, isInternal);
                        if (videoCnt > 0 || directCnt > 0)
                        {
                            blockers.Add(new DeletePreviewBlockerDto
                            {
                                Code = "MODEL_INFLIGHT_JOBS",
                                Category = "inflight",
                                Title = "关联线路存在在途视频任务",
                                Count = (int)(videoCnt + directCnt),
                                Items = new() { $"{videoCnt} 个运行中视频任务 / {directCnt} 个保留期内直连任务" },
                                AutoDetachable = false,
                                HardBlocked = true,
                            });
                        }
                    }

                    return OneClickUnbindDeletePolicy.FinalizePreview(entityType, id, displayName, modelName, doc.AsNullableString("ModelType"), blockers);
                }

                case OneClickUnbindDeletePolicy.EntityPlatform:
                {
                    var doc = await gwPlatforms.Find(TenantAccess.Filter(http, fb.Eq("_id", id))).FirstOrDefaultAsync(ct);
                    if (doc is null && isInternal)
                        doc = await mapPlatforms.Find(fb.Eq("_id", id)).FirstOrDefaultAsync(ct);
                    if (doc is null) return null;

                    var name = doc.AsNullableString("Name") ?? id;
                    var childGwModels = await gwModels.Find(TenantAccess.Filter(http, fb.Eq("PlatformId", id))).ToListAsync(ct);
                    var childMapModels = isInternal ? await mapModels.Find(fb.Eq("PlatformId", id)).ToListAsync(ct) : new();
                    var allChildModels = childGwModels.Concat(childMapModels).ToList();
                    var modelIds = allChildModels.Select(m => m.GetStringOrEmpty("_id")).Where(x => x.Length > 0).Distinct(StringComparer.Ordinal).ToList();

                    if (allChildModels.Count > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "PLATFORM_CHILD_MODELS",
                            Category = "model",
                            Title = "下属物理型号",
                            Count = modelIds.Count,
                            Items = allChildModels.Select(m => m.AsNullableString("ModelName") ?? m.AsNullableString("Name") ?? m.GetStringOrEmpty("_id"))
                                .Distinct(StringComparer.Ordinal).Take(20).ToList(),
                            AutoDetachable = true,
                        });
                    }

                    var offeringIds = new List<string>();
                    if (modelIds.Count > 0)
                    {
                        var kindFilter = fb.Or(fb.Eq("TargetKind", "model"), fb.Exists("TargetKind", false), fb.Eq("TargetKind", BsonNull.Value));
                        var offerings = await gwModelOfferings.Find(TenantAccess.Filter(http,
                            fb.And(kindFilter, fb.In("TargetId", modelIds)))).ToListAsync(ct);
                        offeringIds = offerings.Select(o => o.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToList();
                        if (offerings.Count > 0)
                        {
                            var logicalIds = offerings.Select(o => o.GetStringOrEmpty("LogicalModelId")).Distinct(StringComparer.Ordinal).ToList();
                            var logicalMap = (await gwLogicalModels.Find(TenantAccess.Filter(http, fb.In("_id", logicalIds))).ToListAsync(ct))
                                .ToDictionary(x => x.GetStringOrEmpty("_id"), x => x.AsNullableString("Name") ?? x.AsNullableString("PublicId") ?? x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
                            blockers.Add(new DeletePreviewBlockerDto
                            {
                                Code = "PLATFORM_OFFERINGS",
                                Category = "offering",
                                Title = "关联公开模型线路",
                                Count = offerings.Count,
                                Items = offerings.Select(o => logicalMap.TryGetValue(o.GetStringOrEmpty("LogicalModelId"), out var ln) ? ln : o.GetStringOrEmpty("LogicalModelId"))
                                    .Distinct(StringComparer.Ordinal).Take(20).ToList(),
                                AutoDetachable = true,
                            });
                        }
                    }

                    var poolFilter = fb.ElemMatch<BsonDocument>("Models", fb.Eq("PlatformId", id));
                    var pools = await gwModelPools.Find(TenantAccess.Filter(http, poolFilter)).ToListAsync(ct);
                    if (isInternal) pools.AddRange(await mapModelGroups.Find(poolFilter).ToListAsync(ct));
                    var poolNames = pools.Select(p => p.AsNullableString("Name") ?? p.GetStringOrEmpty("_id")).Distinct(StringComparer.Ordinal).ToList();
                    if (poolNames.Count > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "PLATFORM_POOL_MEMBERS",
                            Category = "pool",
                            Title = "模型池成员引用",
                            Count = poolNames.Count,
                            Items = poolNames.Take(20).ToList(),
                            AutoDetachable = true,
                        });
                    }

                    if (isInternal)
                    {
                        foreach (var q in MapLogicalModelReferencePolicy.BuildLegacyPlatformQueries(id))
                        {
                            var cnt = await mapDatabase.GetCollection<BsonDocument>(q.CollectionName).CountDocumentsAsync(q.Filter, cancellationToken: ct);
                            if (cnt > 0)
                            {
                                blockers.Add(new DeletePreviewBlockerDto
                                {
                                    Code = $"PLATFORM_MAP_{q.CollectionName.ToUpperInvariant()}",
                                    Category = "map_reference",
                                    Title = $"MAP 遗留直连绑定（{q.Usage}）",
                                    Count = (int)cnt,
                                    Items = new() { $"{q.Usage} {cnt} 项" },
                                    AutoDetachable = true,
                                });
                            }
                        }

                        var imageCnt = await mapImageGenRuns.CountDocumentsAsync(fb.And(
                            fb.Eq(MapLogicalModelReferencePolicy.ImageRunPlatformField, id),
                            fb.Nin(MapLogicalModelReferencePolicy.ImageRunStatusField, MapLogicalModelReferencePolicy.TerminalImageRunStatuses)), cancellationToken: ct);
                        var (videoCnt, directCnt, _) = await CountInFlightForOfferingsAsync(offeringIds, null, false);
                        if (imageCnt > 0 || videoCnt > 0 || directCnt > 0)
                        {
                            var items = new List<string>();
                            if (imageCnt > 0) items.Add($"{imageCnt} 个未结束生图任务");
                            if (videoCnt > 0) items.Add($"{videoCnt} 个未完成视频任务");
                            if (directCnt > 0) items.Add($"{directCnt} 个保留期内直连视频任务");
                            blockers.Add(new DeletePreviewBlockerDto
                            {
                                Code = "PLATFORM_INFLIGHT_JOBS",
                                Category = "inflight",
                                Title = "存在运行中的在途任务",
                                Count = (int)(imageCnt + videoCnt + directCnt),
                                Items = items,
                                AutoDetachable = false,
                                HardBlocked = true,
                            });
                        }
                    }

                    return OneClickUnbindDeletePolicy.FinalizePreview(
                        entityType, id, name, doc.AsNullableString("ApiUrl") ?? string.Empty, null, blockers);
                }

                case OneClickUnbindDeletePolicy.EntityExchange:
                {
                    var doc = await gwModelExchanges.Find(TenantAccess.Filter(http, fb.Eq("_id", id))).FirstOrDefaultAsync(ct);
                    if (doc is null) return null;
                    var name = doc.AsNullableString("Name") ?? id;

                    var poolCandidates = await gwModelPools.Find(TenantAccess.Filter(http)).ToListAsync(ct);
                    if (isInternal)
                    {
                        poolCandidates.AddRange(await mapModelGroups.Find(fb.ElemMatch<BsonDocument>(
                            "Models", fb.In("PlatformId", new[] { id, "__exchange__" }))).ToListAsync(ct));
                    }
                    var matchedPools = poolCandidates
                        .Where(p => OneClickUnbindDeletePolicy.PoolReferencesExchange(p, doc))
                        .Select(p => p.AsNullableString("Name") ?? p.GetStringOrEmpty("_id"))
                        .Distinct(StringComparer.Ordinal)
                        .ToList();
                    if (matchedPools.Count > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "EXCHANGE_POOL_MEMBERS",
                            Category = "pool",
                            Title = "模型池成员引用",
                            Count = matchedPools.Count,
                            Items = matchedPools.Take(20).ToList(),
                            AutoDetachable = true,
                        });
                    }

                    var offerings = await gwModelOfferings.Find(TenantAccess.Filter(http,
                        fb.And(fb.Eq("TargetKind", "exchange"), fb.Eq("TargetId", id)))).ToListAsync(ct);
                    if (offerings.Count > 0)
                    {
                        var logicalIds = offerings.Select(o => o.GetStringOrEmpty("LogicalModelId")).Distinct(StringComparer.Ordinal).ToList();
                        var logicalMap = (await gwLogicalModels.Find(TenantAccess.Filter(http, fb.In("_id", logicalIds))).ToListAsync(ct))
                            .ToDictionary(x => x.GetStringOrEmpty("_id"), x => x.AsNullableString("Name") ?? x.AsNullableString("PublicId") ?? x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "EXCHANGE_OFFERINGS",
                            Category = "offering",
                            Title = "公开模型线路引用",
                            Count = offerings.Count,
                            Items = offerings.Select(o => logicalMap.TryGetValue(o.GetStringOrEmpty("LogicalModelId"), out var ln) ? ln : o.GetStringOrEmpty("LogicalModelId"))
                                .Distinct(StringComparer.Ordinal).Take(20).ToList(),
                            AutoDetachable = true,
                        });

                        var offIds = offerings.Select(o => o.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToList();
                        var (videoCnt, directCnt, _) = await CountInFlightForOfferingsAsync(offIds, null, isInternal);
                        if (videoCnt > 0 || directCnt > 0)
                        {
                            blockers.Add(new DeletePreviewBlockerDto
                            {
                                Code = "EXCHANGE_INFLIGHT_JOBS",
                                Category = "inflight",
                                Title = "关联线路存在在途视频任务",
                                Count = (int)(videoCnt + directCnt),
                                Items = new() { $"{videoCnt} 个运行中视频任务 / {directCnt} 个保留期内直连任务" },
                                AutoDetachable = false,
                                HardBlocked = true,
                            });
                        }
                    }

                    return OneClickUnbindDeletePolicy.FinalizePreview(
                        entityType, id, name, doc.AsNullableString("TargetUrl") ?? string.Empty, null, blockers);
                }

                case OneClickUnbindDeletePolicy.EntityServiceKey:
                {
                    var scopeFilter = fb.Eq("_id", id);
                    if (access.Role == LlmGwTenantRoles.Developer)
                        scopeFilter &= fb.Eq("CreatedByUserId", access.UserId);
                    var key = await serviceKeys.Find(TenantAccess.FilterTeamScope(http, scopeFilter)).FirstOrDefaultAsync(ct);
                    if (key is null) return null;

                    var name = key.AsNullableString("Name") ?? id;
                    var issuanceState = key.AsNullableString("IssuanceState");
                    var rotationState = key.AsNullableString("RotationState") ?? "active";
                    var successorId = key.AsNullableString("RotatedByKeyId");
                    var predecessorId = key.AsNullableString("RotatesKeyId");

                    if (!string.IsNullOrWhiteSpace(issuanceState) && !string.Equals(issuanceState, "issued", StringComparison.Ordinal))
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "SERVICE_KEY_ISSUANCE_PENDING",
                            Category = "status",
                            Title = "密钥仍在签发流程中",
                            Count = 1,
                            Items = new() { $"当前签发状态：{issuanceState}" },
                            AutoDetachable = false,
                            HardBlocked = true,
                        });
                    }
                    else if (!string.IsNullOrWhiteSpace(successorId) && !string.Equals(rotationState, "client-switched", StringComparison.Ordinal))
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "ROTATION_AWAITING_CUTOVER",
                            Category = "rotation",
                            Title = $"处于轮换中间态（{rotationState}）",
                            Count = 1,
                            Items = new() { $"将一键完成轮换收口（新密钥 {successorId} 置为 completed）并撤销当前旧密钥" },
                            AutoDetachable = true,
                        });
                    }
                    else if (!string.IsNullOrWhiteSpace(predecessorId) && string.Equals(rotationState, "new-key-created", StringComparison.Ordinal))
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "ROTATION_NEW_KEY_CREATED",
                            Category = "rotation",
                            Title = "新密钥尚未完成切换（new-key-created）",
                            Count = 1,
                            Items = new() { $"将一键中止轮换并恢复旧密钥 {predecessorId} 为 active，同时撤销当前新密钥" },
                            AutoDetachable = true,
                        });
                    }
                    else if (!string.IsNullOrWhiteSpace(predecessorId) && string.Equals(rotationState, "client-switched", StringComparison.Ordinal))
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "ROTATION_CLIENT_SWITCHED_NEW_KEY",
                            Category = "rotation",
                            Title = "客户端已切换，旧密钥尚未撤销",
                            Count = 1,
                            Items = new() { $"将一键清理旧密钥 {predecessorId} 的轮换引用并撤销当前密钥" },
                            AutoDetachable = true,
                        });
                    }

                    return OneClickUnbindDeletePolicy.FinalizePreview(
                        entityType, id, name, $"状态：{rotationState}", null, blockers);
                }

                case OneClickUnbindDeletePolicy.EntityTeam:
                {
                    var team = await teams.Find(fb.And(fb.Eq("_id", id), fb.Eq("TenantId", tenantId))).FirstOrDefaultAsync(ct);
                    if (team is null) return null;
                    var teamName = team.AsNullableString("Name") ?? id;

                    var memberDocs = await memberships.Find(fb.And(
                        fb.Eq("TenantId", tenantId),
                        fb.AnyEq("TeamIds", id))).ToListAsync(ct);
                    if (memberDocs.Count > 0)
                    {
                        var userIds = memberDocs.Select(m => m.GetStringOrEmpty("UserId")).Where(x => x.Length > 0).Distinct(StringComparer.Ordinal).ToList();
                        var userMap = userIds.Count == 0
                            ? new Dictionary<string, string>()
                            : (await gwUsers.Find(fb.In("_id", userIds)).ToListAsync(ct))
                                .ToDictionary(u => u.GetStringOrEmpty("_id"), u => u.AsNullableString("Username") ?? u.GetStringOrEmpty("_id"), StringComparer.Ordinal);
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "TEAM_MEMBERS",
                            Category = "membership",
                            Title = "团队成员归属",
                            Count = memberDocs.Count,
                            Items = userIds.Take(20).Select(uid => userMap.TryGetValue(uid, out var uname) ? uname : uid).ToList(),
                            AutoDetachable = true,
                        });
                    }

                    var teamKeys = await serviceKeys.Find(TenantAccess.Filter(http, fb.Eq("TeamId", id))).ToListAsync(ct);
                    if (teamKeys.Count > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "TEAM_SERVICE_KEYS",
                            Category = "service_key",
                            Title = "团队下属接入密钥",
                            Count = teamKeys.Count,
                            Items = teamKeys.Take(20).Select(k => k.AsNullableString("Name") ?? k.GetStringOrEmpty("_id")).ToList(),
                            AutoDetachable = true,
                        });
                    }

                    var teamCallers = await gwAppCallers.Find(TenantAccess.Filter(http, fb.Eq("TeamId", id))).ToListAsync(ct);
                    if (teamCallers.Count > 0)
                    {
                        blockers.Add(new DeletePreviewBlockerDto
                        {
                            Code = "TEAM_APP_CALLERS",
                            Category = "app_caller",
                            Title = "团队归属业务调用方",
                            Count = teamCallers.Count,
                            Items = teamCallers.Take(20).Select(c => c.AsNullableString("AppCallerCode") ?? c.GetStringOrEmpty("_id")).ToList(),
                            AutoDetachable = true,
                        });
                    }

                    return OneClickUnbindDeletePolicy.FinalizePreview(
                        entityType, id, teamName, $"状态：{team.AsNullableString("Status") ?? "active"}", null, blockers);
                }

                default:
                    return null;
            }
        }

        // ── GET /gw/lifecycle/delete-preview ──────────────────────────────
        app.MapGet("/gw/lifecycle/delete-preview", async (HttpContext http, string? entityType, string? id) =>
        {
            var normalizedType = OneClickUnbindDeletePolicy.NormalizeEntityType(entityType);
            if (!OneClickUnbindDeletePolicy.SupportedEntityTypes.Contains(normalizedType))
                return JsonFail("INVALID_ENTITY_TYPE", $"不支持的实体类型：{entityType}", jsonOptions, 400);
            if (string.IsNullOrWhiteSpace(id))
                return JsonFail("INVALID_ID", "缺少目标 ID", jsonOptions, 400);
            if (!HasEntityPermission(http, normalizedType))
                return JsonFail("FORBIDDEN", "当前角色无权操作该资源", jsonOptions, 403);

            var preview = await BuildPreviewAsync(http, normalizedType, id.Trim(), http.RequestAborted);
            if (preview is null)
                return JsonFail("NOT_FOUND", "目标对象不存在或不属于当前租户", jsonOptions, 404);
            return JsonOk(preview, jsonOptions);
        }).RequireAuthorization();

        // ── POST /gw/lifecycle/unbind-and-delete ──────────────────────────
        app.MapPost("/gw/lifecycle/unbind-and-delete", async (HttpContext http, [FromBody] UnbindAndDeleteRequestDto? body) =>
        {
            var normalizedType = OneClickUnbindDeletePolicy.NormalizeEntityType(body?.EntityType);
            var id = body?.Id?.Trim() ?? string.Empty;
            if (!OneClickUnbindDeletePolicy.SupportedEntityTypes.Contains(normalizedType))
                return JsonFail("INVALID_ENTITY_TYPE", $"不支持的实体类型：{body?.EntityType}", jsonOptions, 400);
            if (id.Length == 0)
                return JsonFail("INVALID_ID", "缺少目标 ID", jsonOptions, 400);
            if (!HasEntityPermission(http, normalizedType))
                return JsonFail("FORBIDDEN", "当前角色无权执行一键解绑并删除", jsonOptions, 403);

            var ct = http.RequestAborted;
            var access = TenantAccess.GetRequired(http);
            var tenantId = access.TenantId;
            var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
            var fb = Builders<BsonDocument>.Filter;
            var now = DateTime.UtcNow;

            var preview = await BuildPreviewAsync(http, normalizedType, id, ct);
            if (preview is null)
                return JsonFail("NOT_FOUND", "目标对象不存在或不属于当前租户", jsonOptions, 404);
            if (preview.HardBlocked)
            {
                var hardReasons = preview.Blockers.Where(b => b.HardBlocked).Select(b => b.Title).ToList();
                return JsonFail("LIFECYCLE_HARD_BLOCKED",
                    $"存在无法自动解绑的保护项：{string.Join("、", hardReasons)}。请等待运行中任务结束或取消后再删除。",
                    jsonOptions, 409);
            }

            // 若指定了替代公开模型，先做同租户同用途校验
            BsonDocument? replacementDoc = null;
            var replacementId = body?.ReplacementLogicalModelId?.Trim();
            if (normalizedType == OneClickUnbindDeletePolicy.EntityLogicalModel && !string.IsNullOrWhiteSpace(replacementId))
            {
                if (string.Equals(replacementId, id, StringComparison.Ordinal))
                    return JsonFail("INVALID_REPLACEMENT_MODEL", "替代公开模型不能是正在删除的模型自身", jsonOptions, 400);
                replacementDoc = await gwLogicalModels.Find(TenantAccess.Filter(http, fb.And(
                    fb.Eq("_id", replacementId),
                    fb.Ne("Enabled", false)))).FirstOrDefaultAsync(ct);
                if (replacementDoc is null)
                    return JsonFail("INVALID_REPLACEMENT_MODEL", "替代公开模型不存在、不属于当前租户或已停用", jsonOptions, 400);
                if (!string.Equals(replacementDoc.AsNullableString("ModelType"), preview.ModelType, StringComparison.OrdinalIgnoreCase))
                    return JsonFail("INVALID_REPLACEMENT_MODEL", $"替代公开模型用途（{replacementDoc.AsNullableString("ModelType")}）与当前模型（{preview.ModelType}）不一致", jsonOptions, 400);
            }

            // 执行前先写 required 审计（记录每一个待解绑/迁移对象）
            string auditId;
            try
            {
                auditId = await BeginAuditAsync(
                    http,
                    action: "lifecycle.unbind_and_delete",
                    targetType: normalizedType,
                    targetId: id,
                    targetName: preview.Name,
                    changes: new BsonDocument
                    {
                        { "replacementLogicalModelId", replacementId is null ? BsonNull.Value : (BsonValue)replacementId },
                        { "detachAll", body?.DetachAll ?? true },
                        { "forceDisable", body?.ForceDisable ?? true },
                        { "plannedBlockers", new BsonArray(preview.Blockers.Select(b => new BsonDocument
                            {
                                { "code", b.Code },
                                { "title", b.Title },
                                { "count", b.Count },
                                { "items", new BsonArray(b.Items) },
                            })) },
                    });
            }
            catch
            {
                return JsonFail("AUDIT_FAILED", "操作审计写入失败，本次未修改任何配置，请稍后重试", jsonOptions, 503);
            }

            var detachedSummary = new List<string>();
            try
            {
                switch (normalizedType)
                {
                    case OneClickUnbindDeletePolicy.EntityLogicalModel:
                    {
                        var doc = await gwLogicalModels.Find(TenantAccess.Filter(http, fb.Eq("_id", id))).FirstOrDefaultAsync(CancellationToken.None);
                        if (doc is null) break;
                        var publicId = doc.AsNullableString("PublicId")?.Trim() ?? string.Empty;
                        var wasDefault = doc.AsNullableBool("IsDefaultForType") == true;
                        var claims = ReadStringList(doc, "DefaultForAppCallerCodes");
                        var repPublicId = replacementDoc?.AsNullableString("PublicId")?.Trim();

                        // 1) 先解除当前模型的默认身份与调用方认领（避免撞唯一部分索引）
                        if (wasDefault || claims.Count > 0)
                        {
                            await gwLogicalModels.UpdateOneAsync(
                                TenantAccess.Filter(http, fb.Eq("_id", id)),
                                Builders<BsonDocument>.Update
                                    .Set("IsDefaultForType", false)
                                    .Set("DefaultForAppCallerCodes", new BsonArray())
                                    .Set("UpdatedAt", now),
                                cancellationToken: CancellationToken.None);
                            if (wasDefault) detachedSummary.Add("已解除用途默认模型身份");
                            if (claims.Count > 0) detachedSummary.Add($"已解绑 {claims.Count} 个调用方认领");
                        }

                        // 2) 如指定替代公开模型，把默认身份与认领迁移给它
                        if (replacementDoc is not null && replacementId is not null)
                        {
                            var repUpdate = new List<UpdateDefinition<BsonDocument>> { Builders<BsonDocument>.Update.Set("UpdatedAt", now) };
                            if (wasDefault)
                            {
                                var modelType = doc.AsNullableString("ModelType") ?? string.Empty;
                                await gwLogicalModels.UpdateManyAsync(
                                    TenantAccess.Filter(http, fb.And(fb.Eq("ModelType", modelType), fb.Eq("IsDefaultForType", true))),
                                    Builders<BsonDocument>.Update.Set("IsDefaultForType", false).Set("UpdatedAt", now),
                                    cancellationToken: CancellationToken.None);
                                repUpdate.Add(Builders<BsonDocument>.Update.Set("IsDefaultForType", true));
                                detachedSummary.Add($"已将用途默认转移至「{repPublicId}」");
                            }
                            if (claims.Count > 0)
                            {
                                // 合并并去重既有认领
                                var existingRepClaims = ReadStringList(replacementDoc, "DefaultForAppCallerCodes");
                                var merged = existingRepClaims.Concat(claims).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
                                repUpdate.Add(Builders<BsonDocument>.Update.Set("DefaultForAppCallerCodes", new BsonArray(merged)));
                                detachedSummary.Add($"已将 {claims.Count} 个调用方认领转移至「{repPublicId}」");
                            }
                            await gwLogicalModels.UpdateOneAsync(
                                TenantAccess.Filter(http, fb.Eq("_id", replacementId)),
                                Builders<BsonDocument>.Update.Combine(repUpdate),
                                cancellationToken: CancellationToken.None);
                        }

                        // 3) 清理/迁移 MAP 业务引用
                        if (isInternal)
                        {
                            var exactOrLegacy = string.IsNullOrWhiteSpace(publicId)
                                ? fb.Eq("LogicalModelId", id)
                                : fb.Or(fb.Eq("LogicalModelId", id), fb.And(
                                    fb.In("LogicalModelId", new BsonValue[] { BsonNull.Value, "" }),
                                    fb.Eq("PlatformId", MapLogicalModelReferencePolicy.LogicalModelPlatformId),
                                    fb.Eq("ModelId", publicId)));

                            var arenaCol = mapDatabase.GetCollection<BsonDocument>(MapLogicalModelReferencePolicy.ArenaSlotsCollectionName);
                            if (replacementId is not null && repPublicId is not null)
                            {
                                var r = await arenaCol.UpdateManyAsync(exactOrLegacy,
                                    Builders<BsonDocument>.Update
                                        .Set("LogicalModelId", replacementId)
                                        .Set("PlatformId", MapLogicalModelReferencePolicy.LogicalModelPlatformId)
                                        .Set("ModelId", repPublicId),
                                    cancellationToken: CancellationToken.None);
                                if (r.ModifiedCount > 0) detachedSummary.Add($"已迁移 {r.ModifiedCount} 个竞技场槽位至「{repPublicId}」");
                            }
                            else
                            {
                                var r = await arenaCol.UpdateManyAsync(exactOrLegacy,
                                    Builders<BsonDocument>.Update
                                        .Set("LogicalModelId", BsonNull.Value)
                                        .Set("PlatformId", BsonNull.Value)
                                        .Set("ModelId", BsonNull.Value),
                                    cancellationToken: CancellationToken.None);
                                if (r.ModifiedCount > 0) detachedSummary.Add($"已清空 {r.ModifiedCount} 个竞技场槽位引用");
                            }

                            foreach (var (colName, arrayField, label) in new[]
                            {
                                (MapLogicalModelReferencePolicy.ModelLabExperimentsCollectionName, "SelectedModels", "模型实验台实验"),
                                (MapLogicalModelReferencePolicy.ModelLabModelSetsCollectionName, "Models", "模型实验台模型集合"),
                                (MapLogicalModelReferencePolicy.ModelLabGroupsCollectionName, "Models", "模型实验台分组"),
                            })
                            {
                                var col = mapDatabase.GetCollection<BsonDocument>(colName);
                                var r = await col.UpdateManyAsync(
                                    fb.ElemMatch<BsonDocument>(arrayField, exactOrLegacy),
                                    Builders<BsonDocument>.Update.PullFilter<BsonDocument>(arrayField, exactOrLegacy),
                                    cancellationToken: CancellationToken.None);
                                if (r.ModifiedCount > 0) detachedSummary.Add($"已从 {r.ModifiedCount} 项{label}摘除引用");
                            }

                            if (!string.IsNullOrWhiteSpace(publicId))
                            {
                                if (repPublicId is not null)
                                {
                                    var r1 = await mapAppSettings.UpdateManyAsync(
                                        fb.Eq(MapLogicalModelReferencePolicy.VisualPolicyDefaultField, publicId),
                                        Builders<BsonDocument>.Update.Set(MapLogicalModelReferencePolicy.VisualPolicyDefaultField, repPublicId),
                                        cancellationToken: CancellationToken.None);
                                    if (r1.ModifiedCount > 0) detachedSummary.Add($"已切换视觉创作默认策略至「{repPublicId}」");
                                }
                                else
                                {
                                    var r1 = await mapAppSettings.UpdateManyAsync(
                                        fb.Eq(MapLogicalModelReferencePolicy.VisualPolicyDefaultField, publicId),
                                        Builders<BsonDocument>.Update.Set(MapLogicalModelReferencePolicy.VisualPolicyDefaultField, BsonNull.Value),
                                        cancellationToken: CancellationToken.None);
                                    if (r1.ModifiedCount > 0) detachedSummary.Add($"已清空视觉创作默认策略");
                                }
                                var r2 = await mapAppSettings.UpdateManyAsync(
                                    fb.Eq(MapLogicalModelReferencePolicy.VisualPolicyModelsField, publicId),
                                    Builders<BsonDocument>.Update.PullFilter<BsonDocument>("VisualModelPolicy.Models", fb.Eq("ModelId", publicId)),
                                    cancellationToken: CancellationToken.None);
                                if (r2.ModifiedCount > 0) detachedSummary.Add($"已从视觉创作模型列表摘除「{publicId}」");

                                var akFixedFilter = fb.And(
                                    fb.Eq(MapLogicalModelReferencePolicy.AgentKeyModelModeField, MapLogicalModelReferencePolicy.AgentKeyFixedModelMode),
                                    fb.Eq(MapLogicalModelReferencePolicy.AgentKeyFixedModelField, publicId));
                                var akFixed = await mapAgentApiKeys.UpdateManyAsync(
                                    akFixedFilter,
                                    repPublicId is not null
                                        ? Builders<BsonDocument>.Update.Set(MapLogicalModelReferencePolicy.AgentKeyFixedModelField, repPublicId)
                                        : Builders<BsonDocument>.Update
                                            .Set(MapLogicalModelReferencePolicy.AgentKeyModelModeField, 0)
                                            .Set(MapLogicalModelReferencePolicy.AgentKeyFixedModelField, BsonNull.Value),
                                    cancellationToken: CancellationToken.None);
                                if (akFixed.ModifiedCount > 0)
                                    detachedSummary.Add(repPublicId is not null
                                        ? $"已迁移 {akFixed.ModifiedCount} 把智能体固定绑定密钥至「{repPublicId}」"
                                        : $"已解绑 {akFixed.ModifiedCount} 把智能体固定绑定密钥");

                                var rChat = await mapAgentApiKeys.UpdateManyAsync(
                                    fb.Eq(MapLogicalModelReferencePolicy.AgentKeyOpenApiChatModelsField, publicId),
                                    Builders<BsonDocument>.Update.Pull(MapLogicalModelReferencePolicy.AgentKeyOpenApiChatModelsField, publicId),
                                    cancellationToken: CancellationToken.None);
                                var rImg = await mapAgentApiKeys.UpdateManyAsync(
                                    fb.Eq(MapLogicalModelReferencePolicy.AgentKeyOpenApiImageModelsField, publicId),
                                    Builders<BsonDocument>.Update.Pull(MapLogicalModelReferencePolicy.AgentKeyOpenApiImageModelsField, publicId),
                                    cancellationToken: CancellationToken.None);
                                if (rChat.ModifiedCount + rImg.ModifiedCount > 0)
                                    detachedSummary.Add($"已从 {rChat.ModifiedCount + rImg.ModifiedCount} 把 OpenAPI 密钥白名单摘除");
                            }
                        }

                        // 4) 先删模型本体再删全部关联线路（与主删除语义一致）
                        await gwLogicalModels.DeleteOneAsync(TenantAccess.Filter(http, fb.Eq("_id", id)), CancellationToken.None);
                        var offDel = await gwModelOfferings.DeleteManyAsync(
                            TenantAccess.Filter(http, fb.Eq("LogicalModelId", id)),
                            CancellationToken.None);
                        if (offDel.DeletedCount > 0) detachedSummary.Add($"已删除 {offDel.DeletedCount} 条关联上游线路");
                        break;
                    }

                    case OneClickUnbindDeletePolicy.EntityOffering:
                    {
                        await gwModelOfferings.UpdateOneAsync(
                            TenantAccess.Filter(http, fb.Eq("_id", id)),
                            Builders<BsonDocument>.Update.Set("Enabled", false).Set("UpdatedAt", now),
                            cancellationToken: CancellationToken.None);
                        detachedSummary.Add("已强制停用该线路（如有需要请尽快补配替代线路）");
                        await gwModelOfferings.DeleteOneAsync(TenantAccess.Filter(http, fb.Eq("_id", id)), CancellationToken.None);
                        detachedSummary.Add("已删除线路记录");
                        break;
                    }

                    case OneClickUnbindDeletePolicy.EntityModel:
                    {
                        var doc = await gwModels.Find(TenantAccess.Filter(http, fb.Eq("_id", id))).FirstOrDefaultAsync(CancellationToken.None);
                        var isMapLegacy = false;
                        if (doc is null && isInternal)
                        {
                            doc = await mapModels.Find(fb.Eq("_id", id)).FirstOrDefaultAsync(CancellationToken.None);
                            isMapLegacy = doc is not null;
                        }
                        if (doc is null) break;

                        var kindFilter = fb.Or(fb.Eq("TargetKind", "model"), fb.Exists("TargetKind", false), fb.Eq("TargetKind", BsonNull.Value));
                        var offDel = await gwModelOfferings.DeleteManyAsync(
                            TenantAccess.Filter(http, fb.And(kindFilter, fb.Eq("TargetId", id))),
                            CancellationToken.None);
                        if (offDel.DeletedCount > 0) detachedSummary.Add($"已移除 {offDel.DeletedCount} 条关联公开模型线路");

                        var platformId = doc.GetStringOrEmpty("PlatformId");
                        var aliases = new[]
                        {
                            doc.GetStringOrEmpty("_id"),
                            doc.AsNullableString("ModelName") ?? string.Empty,
                            doc.AsNullableString("Name") ?? string.Empty,
                        }.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.Ordinal).ToArray();
                        var pullFilter = fb.And(fb.Eq("PlatformId", platformId), fb.In("ModelId", aliases));
                        var poolUpdate = Builders<BsonDocument>.Update
                            .PullFilter<BsonDocument>("Models", pullFilter)
                            .Set("UpdatedAt", now)
                            .Inc("Version", 1);
                        var gwPoolRes = await gwModelPools.UpdateManyAsync(
                            TenantAccess.Filter(http, fb.ElemMatch<BsonDocument>("Models", pullFilter)),
                            poolUpdate, cancellationToken: CancellationToken.None);
                        long mapPoolMod = 0;
                        if (isInternal)
                        {
                            mapPoolMod = (await mapModelGroups.UpdateManyAsync(
                                fb.ElemMatch<BsonDocument>("Models", pullFilter),
                                poolUpdate, cancellationToken: CancellationToken.None)).ModifiedCount;
                        }
                        if (gwPoolRes.ModifiedCount + mapPoolMod > 0)
                            detachedSummary.Add($"已从 {gwPoolRes.ModifiedCount + mapPoolMod} 个模型池摘除成员");

                        if (isMapLegacy)
                            await mapModels.DeleteOneAsync(fb.Eq("_id", id), CancellationToken.None);
                        else
                            await gwModels.DeleteOneAsync(TenantAccess.Filter(http, fb.Eq("_id", id)), CancellationToken.None);
                        detachedSummary.Add($"已删除物理型号「{preview.Name}」");
                        break;
                    }

                    case OneClickUnbindDeletePolicy.EntityPlatform:
                    {
                        var childGw = await gwModels.Find(TenantAccess.Filter(http, fb.Eq("PlatformId", id))).ToListAsync(CancellationToken.None);
                        var childMap = isInternal ? await mapModels.Find(fb.Eq("PlatformId", id)).ToListAsync(CancellationToken.None) : new();
                        var modelIds = childGw.Concat(childMap).Select(m => m.GetStringOrEmpty("_id")).Where(x => x.Length > 0).Distinct(StringComparer.Ordinal).ToList();

                        if (modelIds.Count > 0)
                        {
                            var kindFilter = fb.Or(fb.Eq("TargetKind", "model"), fb.Exists("TargetKind", false), fb.Eq("TargetKind", BsonNull.Value));
                            var offDel = await gwModelOfferings.DeleteManyAsync(
                                TenantAccess.Filter(http, fb.And(kindFilter, fb.In("TargetId", modelIds))),
                                CancellationToken.None);
                            if (offDel.DeletedCount > 0) detachedSummary.Add($"已清理 {offDel.DeletedCount} 条关联公开模型线路");
                        }

                        var poolFilter = fb.Eq("PlatformId", id);
                        var poolUpdate = Builders<BsonDocument>.Update
                            .PullFilter<BsonDocument>("Models", poolFilter)
                            .Set("UpdatedAt", now)
                            .Inc("Version", 1);
                        var gwPoolRes = await gwModelPools.UpdateManyAsync(
                            TenantAccess.Filter(http, fb.ElemMatch<BsonDocument>("Models", poolFilter)),
                            poolUpdate, cancellationToken: CancellationToken.None);
                        long mapPoolMod = 0;
                        if (isInternal)
                        {
                            mapPoolMod = (await mapModelGroups.UpdateManyAsync(
                                fb.ElemMatch<BsonDocument>("Models", poolFilter),
                                poolUpdate, cancellationToken: CancellationToken.None)).ModifiedCount;
                        }
                        if (gwPoolRes.ModifiedCount + mapPoolMod > 0)
                            detachedSummary.Add($"已从 {gwPoolRes.ModifiedCount + mapPoolMod} 个模型池摘除成员");

                        if (isInternal)
                        {
                            foreach (var q in MapLogicalModelReferencePolicy.BuildLegacyPlatformQueries(id))
                            {
                                var col = mapDatabase.GetCollection<BsonDocument>(q.CollectionName);
                                if (q.CollectionName == MapLogicalModelReferencePolicy.ArenaSlotsCollectionName)
                                {
                                    var r = await col.UpdateManyAsync(q.Filter,
                                        Builders<BsonDocument>.Update.Set("PlatformId", BsonNull.Value).Set("ModelId", BsonNull.Value),
                                        cancellationToken: CancellationToken.None);
                                    if (r.ModifiedCount > 0) detachedSummary.Add($"已清空 {r.ModifiedCount} 个{q.Usage}直连绑定");
                                }
                            }
                        }

                        var mGwDel = await gwModels.DeleteManyAsync(TenantAccess.Filter(http, fb.Eq("PlatformId", id)), CancellationToken.None);
                        long mMapDel = 0;
                        if (isInternal) mMapDel = (await mapModels.DeleteManyAsync(fb.Eq("PlatformId", id), CancellationToken.None)).DeletedCount;
                        if (mGwDel.DeletedCount + mMapDel > 0)
                            detachedSummary.Add($"已删除 {mGwDel.DeletedCount + mMapDel} 个下属物理型号");

                        await gwPlatforms.DeleteOneAsync(TenantAccess.Filter(http, fb.Eq("_id", id)), CancellationToken.None);
                        if (isInternal)
                            await mapPlatforms.DeleteOneAsync(fb.Eq("_id", id), CancellationToken.None);
                        detachedSummary.Add($"已删除上游供应方「{preview.Name}」");
                        break;
                    }

                    case OneClickUnbindDeletePolicy.EntityExchange:
                    {
                        var doc = await gwModelExchanges.Find(TenantAccess.Filter(http, fb.Eq("_id", id))).FirstOrDefaultAsync(CancellationToken.None);
                        if (doc is null) break;

                        var offDel = await gwModelOfferings.DeleteManyAsync(
                            TenantAccess.Filter(http, fb.And(fb.Eq("TargetKind", "exchange"), fb.Eq("TargetId", id))),
                            CancellationToken.None);
                        if (offDel.DeletedCount > 0) detachedSummary.Add($"已删除 {offDel.DeletedCount} 条关联公开模型线路");

                        async Task<int> PullFromPoolsAsync(IMongoCollection<BsonDocument> col, FilterDefinition<BsonDocument> scope)
                        {
                            var touched = 0;
                            var allPools = await col.Find(scope).ToListAsync(CancellationToken.None);
                            foreach (var pool in allPools)
                            {
                                if (!OneClickUnbindDeletePolicy.PoolReferencesExchange(pool, doc)) continue;
                                var arr = pool["Models"].AsBsonArray;
                                var kept = new BsonArray(arr.Where(item =>
                                {
                                    if (!item.IsBsonDocument) return true;
                                    var m = item.AsBsonDocument;
                                    var pid = m.GetStringOrEmpty("PlatformId");
                                    if (string.Equals(pid, id, StringComparison.Ordinal)) return false;
                                    if (string.Equals(pid, "__exchange__", StringComparison.Ordinal)
                                        && OneClickUnbindDeletePolicy.ExchangeSupportsModel(doc, m.GetStringOrEmpty("ModelId")))
                                        return false;
                                    return true;
                                }));
                                await col.UpdateOneAsync(
                                    fb.Eq("_id", pool["_id"]),
                                    Builders<BsonDocument>.Update.Set("Models", kept).Set("UpdatedAt", now).Inc("Version", 1),
                                    cancellationToken: CancellationToken.None);
                                touched++;
                            }
                            return touched;
                        }

                        var gwTouched = await PullFromPoolsAsync(gwModelPools, TenantAccess.Filter(http));
                        var mapTouched = isInternal ? await PullFromPoolsAsync(mapModelGroups, fb.ElemMatch<BsonDocument>(
                            "Models", fb.In("PlatformId", new[] { id, "__exchange__" }))) : 0;
                        if (gwTouched + mapTouched > 0)
                            detachedSummary.Add($"已从 {gwTouched + mapTouched} 个模型池摘除转接上游成员");

                        await gwModelExchanges.DeleteOneAsync(TenantAccess.Filter(http, fb.Eq("_id", id)), CancellationToken.None);
                        detachedSummary.Add($"已删除转接上游「{preview.Name}」");
                        break;
                    }

                    case OneClickUnbindDeletePolicy.EntityServiceKey:
                    {
                        var scopeFilter = fb.Eq("_id", id);
                        if (access.Role == LlmGwTenantRoles.Developer)
                            scopeFilter &= fb.Eq("CreatedByUserId", access.UserId);
                        var keyFilter = TenantAccess.FilterTeamScope(http, scopeFilter);
                        var key = await serviceKeys.Find(keyFilter).FirstOrDefaultAsync(CancellationToken.None);
                        if (key is null) break;

                        var successorId = key.AsNullableString("RotatedByKeyId");
                        var predecessorId = key.AsNullableString("RotatesKeyId");
                        var rotationState = key.AsNullableString("RotationState") ?? "active";

                        if (!string.IsNullOrWhiteSpace(predecessorId) && string.Equals(rotationState, "new-key-created", StringComparison.Ordinal))
                        {
                            var restoreState = key.AsNullableString("PredecessorRotationState");
                            if (restoreState is not ("active" or "completed")) restoreState = "active";
                            await serviceKeys.UpdateOneAsync(
                                TenantAccess.FilterTeamScope(http, fb.And(fb.Eq("_id", predecessorId), fb.Eq("RotatedByKeyId", id))),
                                Builders<BsonDocument>.Update
                                    .Set("RotatedByKeyId", BsonNull.Value)
                                    .Set("RotationState", restoreState)
                                    .Set("UpdatedAt", now),
                                cancellationToken: CancellationToken.None);
                            detachedSummary.Add($"已中止轮换并恢复旧密钥 {predecessorId} 为 {restoreState}");
                        }
                        else if (!string.IsNullOrWhiteSpace(predecessorId) && string.Equals(rotationState, "client-switched", StringComparison.Ordinal))
                        {
                            await serviceKeys.UpdateOneAsync(
                                TenantAccess.FilterTeamScope(http, fb.And(fb.Eq("_id", predecessorId), fb.Eq("RotatedByKeyId", id))),
                                Builders<BsonDocument>.Update
                                    .Set("Enabled", false)
                                    .Set("RotationState", "old-key-revoked")
                                    .Set("UpdatedAt", now),
                                cancellationToken: CancellationToken.None);
                            await serviceKeyDirectory.DeleteOneAsync(fb.And(
                                fb.Eq("TenantId", tenantId),
                                fb.Eq("ServiceKeyId", predecessorId)), CancellationToken.None);
                            detachedSummary.Add($"已一并撤销旧密钥 {predecessorId}");
                        }

                        var targetState = !string.IsNullOrWhiteSpace(successorId) ? "old-key-revoked" : "revoked";
                        await serviceKeys.UpdateOneAsync(
                            keyFilter,
                            Builders<BsonDocument>.Update
                                .Set("Enabled", false)
                                .Set("RotationState", targetState)
                                .Set("UpdatedAt", now),
                            cancellationToken: CancellationToken.None);
                        await serviceKeyDirectory.DeleteOneAsync(fb.And(
                            fb.Eq("TenantId", tenantId),
                            fb.Eq("ServiceKeyId", id)), CancellationToken.None);

                        if (!string.IsNullOrWhiteSpace(successorId))
                        {
                            await serviceKeys.UpdateOneAsync(
                                TenantAccess.FilterTeamScope(http, fb.And(fb.Eq("_id", successorId), fb.Eq("RotatesKeyId", id))),
                                Builders<BsonDocument>.Update.Set("RotationState", "completed").Set("UpdatedAt", now),
                                cancellationToken: CancellationToken.None);
                            detachedSummary.Add($"已将新密钥 {successorId} 收口为 completed 并完成轮换");
                        }
                        detachedSummary.Add($"已撤销密钥「{preview.Name}」（状态：{targetState}）");
                        break;
                    }

                    case OneClickUnbindDeletePolicy.EntityTeam:
                    {
                        var memRes = await memberships.UpdateManyAsync(
                            fb.And(fb.Eq("TenantId", tenantId), fb.AnyEq("TeamIds", id)),
                            Builders<BsonDocument>.Update.Pull("TeamIds", id).Inc("Version", 1).Set("UpdatedAt", now),
                            cancellationToken: CancellationToken.None);
                        if (memRes.ModifiedCount > 0) detachedSummary.Add($"已将 {memRes.ModifiedCount} 位成员移出团队");

                        var keyRes = await serviceKeys.UpdateManyAsync(
                            TenantAccess.Filter(http, fb.Eq("TeamId", id)),
                            Builders<BsonDocument>.Update.Set("TeamId", BsonNull.Value).Set("UpdatedAt", now),
                            cancellationToken: CancellationToken.None);
                        if (keyRes.ModifiedCount > 0) detachedSummary.Add($"已清空 {keyRes.ModifiedCount} 把接入密钥的团队归属");

                        var callerRes = await gwAppCallers.UpdateManyAsync(
                            TenantAccess.Filter(http, fb.Eq("TeamId", id)),
                            Builders<BsonDocument>.Update.Set("TeamId", BsonNull.Value).Set("UpdatedAt", now),
                            cancellationToken: CancellationToken.None);
                        if (callerRes.ModifiedCount > 0) detachedSummary.Add($"已清空 {callerRes.ModifiedCount} 个业务调用方的团队归属");

                        await teams.DeleteOneAsync(fb.And(fb.Eq("_id", id), fb.Eq("TenantId", tenantId)), CancellationToken.None);
                        detachedSummary.Add($"已删除团队「{preview.Name}」");
                        break;
                    }
                }

                await FinishAuditAsync(tenantId, auditId, true, null, new BsonDocument
                {
                    { "detachedSummary", new BsonArray(detachedSummary) },
                });

                return JsonOk(new UnbindAndDeleteResultDto
                {
                    Deleted = true,
                    EntityType = normalizedType,
                    Id = id,
                    ReplacementLogicalModelId = replacementId,
                    DetachedSummary = detachedSummary,
                }, jsonOptions);
            }
            catch (Exception ex)
            {
                await FinishAuditAsync(tenantId, auditId, false, ex.Message, new BsonDocument
                {
                    { "partialSummary", new BsonArray(detachedSummary) },
                });
                return JsonFail("UNBIND_DELETE_FAILED",
                    $"一键解绑并删除未完全成功：{ex.Message}。已完成步骤：{string.Join("；", detachedSummary)}",
                    jsonOptions, 500);
            }
        }).RequireAuthorization();

        // ── GET /gw/lifecycle/cleanup-disabled/preview ────────────────────
        app.MapGet("/gw/lifecycle/cleanup-disabled/preview", async (HttpContext http, string? scope) =>
        {
            var ct = http.RequestAborted;
            var normalizedScope = OneClickUnbindDeletePolicy.NormalizeCleanupScope(scope);
            var tenantFilter = TenantAccess.Filter(http);
            var isInternal = string.Equals(TenantAccess.GetRequired(http).TenantId, internalTenantId, StringComparison.Ordinal);
            var fb = Builders<BsonDocument>.Filter;

            var allLogical = await gwLogicalModels.Find(tenantFilter).ToListAsync(ct);
            var logicalById = allLogical.ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
            var allOfferings = await gwModelOfferings.Find(tenantFilter).ToListAsync(ct);
            var allModels = await gwModels.Find(tenantFilter).ToListAsync(ct);
            var allPlatforms = await gwPlatforms.Find(tenantFilter).ToListAsync(ct);
            var allExchanges = await gwModelExchanges.Find(tenantFilter).ToListAsync(ct);
            var modelById = allModels.ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
            var platformById = allPlatforms.ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
            var exchangeById = allExchanges.ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);

            var offeringCandidates = new List<DisabledOfferingCandidateDto>();
            var modelCandidates = new List<DisabledModelCandidateDto>();

            if (normalizedScope is "offerings" or "all")
            {
                var offeringsByLogical = allOfferings
                    .GroupBy(x => x.GetStringOrEmpty("LogicalModelId"), StringComparer.Ordinal)
                    .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

                foreach (var off in allOfferings.Where(o => o.AsNullableBool("Enabled") == false))
                {
                    var oid = off.GetStringOrEmpty("_id");
                    var lid = off.GetStringOrEmpty("LogicalModelId");
                    logicalById.TryGetValue(lid, out var logical);
                    var siblings = offeringsByLogical.TryGetValue(lid, out var sib) ? sib : new List<BsonDocument>();
                    var hasAlt = OfferingRemovalPolicy.HasUsableAlternative(oid, siblings, allModels, allPlatforms, allExchanges);
                    var (vc, dc, ic) = await CountInFlightForOfferingsAsync([oid], logical?.AsNullableString("PublicId"), isInternal);
                    var inFlight = vc + dc + ic > 0;
                    var targetKind = off.AsNullableString("TargetKind") ?? "model";
                    var targetId = off.GetStringOrEmpty("TargetId");
                    string targetName = off.AsNullableString("UpstreamModelId") ?? targetId;
                    string? providerName = null;
                    if (targetKind == "exchange" && exchangeById.TryGetValue(targetId, out var exDoc))
                    {
                        providerName = exDoc.AsNullableString("Name");
                        targetName = off.AsNullableString("UpstreamModelId") ?? exDoc.AsNullableString("Name") ?? targetId;
                    }
                    else if (modelById.TryGetValue(targetId, out var mDoc))
                    {
                        targetName = off.AsNullableString("UpstreamModelId") ?? mDoc.AsNullableString("ModelName") ?? targetId;
                        if (mDoc.AsNullableString("PlatformId") is { Length: > 0 } pid && platformById.TryGetValue(pid, out var pDoc))
                            providerName = pDoc.AsNullableString("Name");
                    }

                    var safe = hasAlt && !inFlight;
                    var reason = inFlight
                        ? "仍有在途或保留期内的长任务，暂保留"
                        : hasAlt
                            ? "所属公开模型已有其他健康启用线路，可安全清理"
                            : "所属公开模型暂无其他健康启用线路（需勾选「含全部已停用」后清理）";

                    offeringCandidates.Add(new DisabledOfferingCandidateDto
                    {
                        OfferingId = oid,
                        LogicalModelId = lid,
                        LogicalModelName = logical?.AsNullableString("Name") ?? logical?.AsNullableString("PublicId") ?? lid,
                        LogicalModelPublicId = logical?.AsNullableString("PublicId") ?? string.Empty,
                        TargetKind = targetKind,
                        TargetId = targetId,
                        TargetName = targetName,
                        ProviderName = providerName,
                        UpstreamModelId = off.AsNullableString("UpstreamModelId"),
                        HasUsableAlternative = hasAlt,
                        HasInFlightJobs = inFlight,
                        Safe = safe,
                        Reason = reason,
                    });
                }
            }

            if (normalizedScope is "models" or "all")
            {
                var gwPools = await gwModelPools.Find(tenantFilter).ToListAsync(ct);
                if (isInternal) gwPools.AddRange(await mapModelGroups.Find(FilterDefinition<BsonDocument>.Empty).ToListAsync(ct));
                var manualPools = gwPools.Where(p => !OneClickUnbindDeletePolicy.IsManagedAppendOnlyPool(p)).ToList();

                foreach (var m in allModels.Where(x => x.AsNullableBool("Enabled") == false))
                {
                    var mid = m.GetStringOrEmpty("_id");
                    var refOfferings = allOfferings.Where(o =>
                        !string.Equals(o.AsNullableString("TargetKind"), "exchange", StringComparison.OrdinalIgnoreCase)
                        && string.Equals(o.GetStringOrEmpty("TargetId"), mid, StringComparison.Ordinal)).ToList();
                    var refPoolCount = manualPools.Count(p =>
                        p.TryGetValue("Models", out var mv) && mv.IsBsonArray
                        && mv.AsBsonArray.Where(x => x.IsBsonDocument).Any(x => OneClickUnbindDeletePolicy.PoolMemberMatchesModel(x.AsBsonDocument, m)));

                    var refOffIds = refOfferings.Select(o => o.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToList();
                    var (vc, dc, _) = await CountInFlightForOfferingsAsync(refOffIds, null, isInternal);
                    var inFlight = vc + dc > 0;
                    var unreferenced = refOfferings.Count == 0 && refPoolCount == 0;
                    var pid = m.AsNullableString("PlatformId");
                    var pName = pid is not null && platformById.TryGetValue(pid, out var pDoc) ? pDoc.AsNullableString("Name") : null;

                    modelCandidates.Add(new DisabledModelCandidateDto
                    {
                        ModelId = mid,
                        Name = m.AsNullableString("Name") ?? m.AsNullableString("ModelName") ?? mid,
                        ModelName = m.AsNullableString("ModelName") ?? mid,
                        PlatformId = pid,
                        PlatformName = pName,
                        OfferingCount = refOfferings.Count,
                        PoolCount = refPoolCount,
                        Unreferenced = unreferenced,
                        HasInFlightJobs = inFlight,
                        Safe = unreferenced && !inFlight,
                        Reason = inFlight
                            ? "关联线路有在途视频任务，暂保留"
                            : unreferenced
                                ? "已停用且无任何线路或模型池引用，可安全清理"
                                : $"仍被 {refOfferings.Count} 条线路 / {refPoolCount} 个模型池引用，可一键解绑后清理",
                    });
                }
            }

            return JsonOk(new CleanupDisabledPreviewDto
            {
                Scope = normalizedScope,
                Offerings = offeringCandidates,
                Models = modelCandidates,
                Summary = new CleanupDisabledSummaryDto
                {
                    TotalDisabledOfferings = offeringCandidates.Count,
                    SafeOfferingCount = offeringCandidates.Count(x => x.Safe),
                    TotalDisabledModels = modelCandidates.Count,
                    UnreferencedModelCount = modelCandidates.Count(x => x.Unreferenced),
                    SafeModelCount = modelCandidates.Count(x => x.Safe),
                },
            }, jsonOptions);
        }).RequireAuthorization("ConfigWrite");

        // ── POST /gw/lifecycle/cleanup-disabled ───────────────────────────
        app.MapPost("/gw/lifecycle/cleanup-disabled", async (HttpContext http, [FromBody] CleanupDisabledRequestDto? body) =>
        {
            var ct = http.RequestAborted;
            var access = TenantAccess.GetRequired(http);
            var tenantId = access.TenantId;
            var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
            var fb = Builders<BsonDocument>.Filter;
            var tenantFilter = TenantAccess.Filter(http);
            var now = DateTime.UtcNow;

            var normalizedScope = OneClickUnbindDeletePolicy.NormalizeCleanupScope(body?.Scope);
            var includeAll = body?.IncludeAllDisabled == true;
            var unbindRefs = body?.UnbindReferencedModels ?? true;
            var wantOfferings = body?.OfferingIds?.Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => x.Trim()).ToHashSet(StringComparer.Ordinal);
            var wantModels = body?.ModelIds?.Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => x.Trim()).ToHashSet(StringComparer.Ordinal);

            var allLogical = await gwLogicalModels.Find(tenantFilter).ToListAsync(ct);
            var logicalById = allLogical.ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
            var allOfferings = await gwModelOfferings.Find(tenantFilter).ToListAsync(ct);
            var allModels = await gwModels.Find(tenantFilter).ToListAsync(ct);
            var allPlatforms = await gwPlatforms.Find(tenantFilter).ToListAsync(ct);
            var allExchanges = await gwModelExchanges.Find(tenantFilter).ToListAsync(ct);

            var auditId = await BeginAuditAsync(
                http,
                action: "lifecycle.cleanup_disabled",
                targetType: "tenant",
                targetId: tenantId,
                targetName: $"清理已停用（{normalizedScope}）",
                changes: new BsonDocument
                {
                    { "scope", normalizedScope },
                    { "includeAllDisabled", includeAll },
                    { "unbindReferencedModels", unbindRefs },
                    { "requestedOfferings", wantOfferings is null ? 0 : wantOfferings.Count },
                    { "requestedModels", wantModels is null ? 0 : wantModels.Count },
                });

            var deletedOfferings = 0;
            var deletedModels = 0;
            var detachedOfferings = 0;
            var detachedPoolRefs = 0;
            var skipped = new List<string>();
            var removedOfferingIds = new List<string>();
            var removedModelIds = new List<string>();

            try
            {
                if (normalizedScope is "offerings" or "all")
                {
                    var offeringsByLogical = allOfferings
                        .GroupBy(x => x.GetStringOrEmpty("LogicalModelId"), StringComparer.Ordinal)
                        .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

                    var targets = allOfferings.Where(o =>
                        o.AsNullableBool("Enabled") == false
                        && (wantOfferings is null || wantOfferings.Count == 0 || wantOfferings.Contains(o.GetStringOrEmpty("_id")))).ToList();

                    foreach (var off in targets)
                    {
                        var oid = off.GetStringOrEmpty("_id");
                        var lid = off.GetStringOrEmpty("LogicalModelId");
                        logicalById.TryGetValue(lid, out var logical);
                        var siblings = offeringsByLogical.TryGetValue(lid, out var sib) ? sib : new List<BsonDocument>();
                        var hasAlt = OfferingRemovalPolicy.HasUsableAlternative(oid, siblings, allModels, allPlatforms, allExchanges);
                        var (vc, dc, ic) = await CountInFlightForOfferingsAsync([oid], logical?.AsNullableString("PublicId"), isInternal);
                        if (vc + dc + ic > 0)
                        {
                            skipped.Add($"线路 {oid} 仍有在途任务");
                            continue;
                        }
                        if (!hasAlt && !includeAll)
                        {
                            skipped.Add($"线路 {off.AsNullableString("UpstreamModelId") ?? oid} 无其他健康备用线路");
                            continue;
                        }
                        var res = await gwModelOfferings.DeleteOneAsync(
                            TenantAccess.Filter(http, fb.And(fb.Eq("_id", oid), fb.Eq("Enabled", false))),
                            CancellationToken.None);
                        if (res.DeletedCount == 1)
                        {
                            deletedOfferings++;
                            removedOfferingIds.Add(oid);
                            siblings.RemoveAll(s => s.GetStringOrEmpty("_id") == oid);
                        }
                    }
                }

                if (normalizedScope is "models" or "all")
                {
                    var targets = allModels.Where(m =>
                        m.AsNullableBool("Enabled") == false
                        && (wantModels is null || wantModels.Count == 0 || wantModels.Contains(m.GetStringOrEmpty("_id")))).ToList();
                    var kindFilter = fb.Or(fb.Eq("TargetKind", "model"), fb.Exists("TargetKind", false), fb.Eq("TargetKind", BsonNull.Value));

                    foreach (var m in targets)
                    {
                        var mid = m.GetStringOrEmpty("_id");
                        var refOfferings = await gwModelOfferings.Find(TenantAccess.Filter(http,
                            fb.And(kindFilter, fb.Eq("TargetId", mid)))).ToListAsync(CancellationToken.None);
                        var refOffIds = refOfferings.Select(o => o.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToList();
                        var (vc, dc, _) = await CountInFlightForOfferingsAsync(refOffIds, null, isInternal);
                        if (vc + dc > 0)
                        {
                            skipped.Add($"型号 {m.AsNullableString("ModelName") ?? mid} 关联线路仍有在途任务");
                            continue;
                        }
                        if (refOfferings.Count > 0 && !unbindRefs)
                        {
                            skipped.Add($"型号 {m.AsNullableString("ModelName") ?? mid} 仍被 {refOfferings.Count} 条线路引用");
                            continue;
                        }
                        if (refOfferings.Count > 0)
                        {
                            var delOff = await gwModelOfferings.DeleteManyAsync(
                                TenantAccess.Filter(http, fb.And(kindFilter, fb.Eq("TargetId", mid))),
                                CancellationToken.None);
                            detachedOfferings += (int)delOff.DeletedCount;
                        }

                        var platformId = m.GetStringOrEmpty("PlatformId");
                        var aliases = new[]
                        {
                            mid,
                            m.AsNullableString("ModelName") ?? string.Empty,
                            m.AsNullableString("Name") ?? string.Empty,
                        }.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.Ordinal).ToArray();
                        var pullFilter = fb.And(fb.Eq("PlatformId", platformId), fb.In("ModelId", aliases));
                        var poolUpdate = Builders<BsonDocument>.Update
                            .PullFilter<BsonDocument>("Models", pullFilter)
                            .Set("UpdatedAt", now)
                            .Inc("Version", 1);
                        var pRes = await gwModelPools.UpdateManyAsync(
                            TenantAccess.Filter(http, fb.ElemMatch<BsonDocument>("Models", pullFilter)),
                            poolUpdate, cancellationToken: CancellationToken.None);
                        detachedPoolRefs += (int)pRes.ModifiedCount;
                        if (isInternal)
                        {
                            var mpRes = await mapModelGroups.UpdateManyAsync(
                                fb.ElemMatch<BsonDocument>("Models", pullFilter),
                                poolUpdate, cancellationToken: CancellationToken.None);
                            detachedPoolRefs += (int)mpRes.ModifiedCount;
                        }

                        var mRes = await gwModels.DeleteOneAsync(
                            TenantAccess.Filter(http, fb.And(fb.Eq("_id", mid), fb.Eq("Enabled", false))),
                            CancellationToken.None);
                        if (mRes.DeletedCount == 1)
                        {
                            deletedModels++;
                            removedModelIds.Add(mid);
                        }
                    }
                }

                await FinishAuditAsync(tenantId, auditId, true, null, new BsonDocument
                {
                    { "deletedOfferings", deletedOfferings },
                    { "deletedModels", deletedModels },
                    { "detachedOfferings", detachedOfferings },
                    { "detachedPoolRefs", detachedPoolRefs },
                    { "removedOfferingIds", new BsonArray(removedOfferingIds) },
                    { "removedModelIds", new BsonArray(removedModelIds) },
                    { "skipped", new BsonArray(skipped) },
                });

                var message = $"已清理 {deletedOfferings} 条已停用线路、{deletedModels} 个已停用型号"
                    + (detachedOfferings > 0 || detachedPoolRefs > 0 ? $"（同时解绑 {detachedOfferings} 条引用线路、{detachedPoolRefs} 处池成员）" : string.Empty)
                    + (skipped.Count > 0 ? $"，保留跳过 {skipped.Count} 项" : string.Empty);

                return JsonOk(new CleanupDisabledResultDto
                {
                    DeletedOfferings = deletedOfferings,
                    DeletedModels = deletedModels,
                    DetachedOfferings = detachedOfferings,
                    DetachedPoolRefs = detachedPoolRefs,
                    Skipped = skipped,
                    Message = message,
                }, jsonOptions);
            }
            catch (Exception ex)
            {
                await FinishAuditAsync(tenantId, auditId, false, ex.Message);
                return JsonFail("CLEANUP_DISABLED_FAILED", $"批量清理已停用项失败：{ex.Message}", jsonOptions, 500);
            }
        }).RequireAuthorization("ConfigWrite");
    }
}
