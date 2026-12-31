using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Governance;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;

namespace PrdAgent.LlmGw.LogicalModels;

/// <summary>
/// 公开模型一键批量替换底层对照上游模型的纯规划与执行服务。
///
/// 复用 <see cref="OfferingTargetEligibility"/>、<see cref="AsrOfferingContractPolicy"/> 与
/// <see cref="OfferingIdentityPolicy"/> 的唯一判据，不另写第二套校验。
/// 默认 <c>DryRun = true</c> 先预览全部受影响模型与旧线路处理计划；确认后逐项应用，单条失败不影响其余项与审计记录。
/// </summary>
public static class BatchReplaceUpstreamService
{
    public const int MaxBatchSize = 100;

    /// <summary>计算目标线路应采用的优先级，保证替换后新目标稳居队首。</summary>
    public static int ComputeTargetPriority(
        int? requestedPriority,
        bool disablePreviousOfferings,
        IReadOnlyCollection<BsonDocument> existingOfferings,
        string? matchedOfferingId)
    {
        var otherEnabledPriorities = existingOfferings
            .Where(x => !x.Contains("SupersededByOfferingId")
                && x.AsNullableBool("Enabled") == true
                && !string.Equals(x.GetStringOrEmpty("_id"), matchedOfferingId, StringComparison.Ordinal))
            .Select(x => x.AsNullableInt("Priority") ?? 100)
            .ToList();

        // 保留旧线路作备时，将新主线优先级上界限制在 9990，确保顺移后的旧线路（<= 10000）始终严格排在其后。
        var maxAllowed = !disablePreviousOfferings && otherEnabledPriorities.Count > 0 ? 9990 : 10000;
        if (requestedPriority.HasValue)
            return Math.Clamp(requestedPriority.Value, 0, maxAllowed);

        if (disablePreviousOfferings)
            return 100;

        if (otherEnabledPriorities.Count == 0)
            return 100;

        var lowest = otherEnabledPriorities.Min();
        return Math.Clamp(lowest - 10, 0, maxAllowed);
    }

    /// <summary>
    /// 校验「保留旧线路作备」是否与当前路由策略兼容。
    /// 运行时 GatewayRouteSelection.QueueByStrategy 仅在 priority 策略下按 Priority 严格决定主备；
    /// weighted / round_robin / least_latency 策略下保留已启用旧线路会让旧型号继续参与首发分流，
    /// 无法兑现「仅作备用」语义，因此拒绝该选项并明确告知运维动作。
    /// </summary>
    public static string? ValidateStandbySemantics(
        string? routingStrategy,
        bool disablePreviousOfferings,
        int otherEnabledOfferingCount)
    {
        if (disablePreviousOfferings || otherEnabledOfferingCount <= 0)
            return null;

        var normalized = CallTracePlanner.NormalizeStrategy(routingStrategy) ?? CallTracePlanner.StrategyPriority;
        if (string.Equals(normalized, CallTracePlanner.StrategyPriority, StringComparison.Ordinal))
            return null;

        return $"当前路由策略为 {normalized}，保留旧线路时旧型号仍会参与首发分流，无法保证仅作备用；请勾选「停用旧线路」或先将策略切换为 priority";
    }

    /// <summary>
    /// 依据共享路由判据 <see cref="CallTracePlanner.QueueByStrategy"/>（镜像自 GatewayRouteSelection）
    /// 推演替换后的实际首发队首。即便在 priority 策略下，健康档（Healthy=0 优于 Degraded=1）仍高于 Priority：
    /// 若既有目标线路处于降级态而保留的旧线路处于健康态，仅调整优先级仍无法让新型号成为主力，必须拒绝保留旧线。
    /// </summary>
    /// <summary>
    /// 复用 <see cref="OfferingTargetEligibility.Evaluate"/> 判断线路所指向的上游模型/平台或兑换所别名是否真实可用，
    /// 与运行时路由一致，避免把已停用/失效目标计入当前主线或主备冲突判定。
    /// </summary>
    public static bool IsOfferingTargetUsable(
        BsonDocument offering,
        IReadOnlyDictionary<string, BsonDocument> modelById,
        IReadOnlyDictionary<string, BsonDocument> exchangeById,
        IReadOnlyDictionary<string, BsonDocument> platformById)
    {
        var kind = (offering.AsNullableString("TargetKind") ?? "model").Trim().ToLowerInvariant();
        var targetId = offering.GetStringOrEmpty("TargetId");
        var explicitId = offering.AsNullableString("UpstreamModelId");
        if (string.Equals(kind, "exchange", StringComparison.Ordinal))
        {
            exchangeById.TryGetValue(targetId, out var exchange);
            return OfferingTargetEligibility.Evaluate("exchange", exchange, null, explicitId) is null;
        }

        modelById.TryGetValue(targetId, out var model);
        BsonDocument? platform = null;
        if (model?.AsNullableString("PlatformId") is { Length: > 0 } pid)
            platformById.TryGetValue(pid, out platform);
        return OfferingTargetEligibility.Evaluate("model", model, platform, explicitId) is null;
    }

    public static string? ValidatePostReplacePrimary(
        string? routingStrategy,
        bool disablePreviousOfferings,
        BsonDocument? matchedExisting,
        IReadOnlyCollection<BsonDocument> otherEnabled,
        int targetPriority,
        Func<BsonDocument, bool>? isTargetUsable = null)
    {
        var usableOthers = isTargetUsable is null
            ? otherEnabled
            : otherEnabled.Where(isTargetUsable).ToList();
        var strategyError = ValidateStandbySemantics(routingStrategy, disablePreviousOfferings, usableOthers.Count);
        if (strategyError is not null)
            return strategyError;

        if (disablePreviousOfferings || usableOthers.Count == 0)
            return null;

        const string targetCandidateId = "__batch_replace_target__";
        var candidates = new List<CallTracePlanner.RouteCandidate>(usableOthers.Count + 1)
        {
            new(
                targetCandidateId,
                targetPriority,
                matchedExisting?.AsNullableInt("Weight") ?? 100,
                matchedExisting?.AsNullableInt("HealthStatus") ?? 0,
                Enabled: true,
                TargetUsable: true,
                AvgLatencyMs: matchedExisting?.AsNullableLong("AvgLatencyMs")),
        };
        foreach (var other in usableOthers)
        {
            var otherPriority = other.AsNullableInt("Priority") ?? 100;
            var shiftedPriority = otherPriority <= targetPriority
                ? Math.Min(10000, targetPriority + 10)
                : otherPriority;
            candidates.Add(new CallTracePlanner.RouteCandidate(
                other.GetStringOrEmpty("_id"),
                shiftedPriority,
                other.AsNullableInt("Weight") ?? 100,
                other.AsNullableInt("HealthStatus") ?? 0,
                Enabled: true,
                TargetUsable: true,
                AvgLatencyMs: other.AsNullableLong("AvgLatencyMs")));
        }

        var queue = CallTracePlanner.QueueByStrategy(candidates, CallTracePlanner.StrategyPriority, seed: 0);
        if (queue.Count > 0 && string.Equals(queue[0].Id, targetCandidateId, StringComparison.Ordinal))
            return null;

        return "目标线路当前处于降级态（Degraded），但保留的旧线路处于健康态（Healthy）；运行时按健康档优先仍会先走旧线路，无法保证新型号成为主力，请勾选「停用旧线路」或待目标线路恢复健康后再保留作备";
    }

    /// <summary>
    /// 依据共享路由判据 <see cref="CallTracePlanner.QueueByStrategy"/>（镜像自 GatewayRouteSelection）
    /// 选出当前生效的代表主线路，用于预览展示与目录分层判定，避免仅按 Priority 取错当前主上游。
    /// </summary>
    public static BsonDocument? SelectCurrentPrimaryOffering(
        string? routingStrategy,
        IReadOnlyList<BsonDocument> existing,
        Func<BsonDocument, bool>? isTargetUsable = null)
    {
        if (existing.Count == 0) return null;
        var byId = new Dictionary<string, BsonDocument>(StringComparer.Ordinal);
        var candidates = new List<CallTracePlanner.RouteCandidate>(existing.Count);
        foreach (var doc in existing)
        {
            var id = doc.GetStringOrEmpty("_id");
            if (id.Length == 0) continue;
            byId[id] = doc;
            candidates.Add(new CallTracePlanner.RouteCandidate(
                id,
                doc.AsNullableInt("Priority") ?? 100,
                doc.AsNullableInt("Weight") ?? 100,
                doc.AsNullableInt("HealthStatus") ?? 0,
                doc.AsNullableBool("Enabled") == true,
                TargetUsable: isTargetUsable?.Invoke(doc) ?? true,
                AvgLatencyMs: doc.AsNullableLong("AvgLatencyMs")));
        }

        var queued = CallTracePlanner.QueueByStrategy(candidates, routingStrategy, seed: 0);
        if (queued.Count > 0 && byId.TryGetValue(queued[0].Id, out var primary))
            return primary;

        return existing.FirstOrDefault(x => x.AsNullableBool("Enabled") == true && (isTargetUsable?.Invoke(x) ?? true))
            ?? existing.FirstOrDefault(x => x.AsNullableBool("Enabled") == true)
            ?? existing.FirstOrDefault();
    }

    /// <summary>判定当前目标线路是否已处于目标协议、启用状态且满足主备队首要求。</summary>
    public static bool IsAlreadyPrimaryAndClean(
        BsonDocument? matchedExisting,
        string? routingStrategy,
        bool disablePreviousOfferings,
        IReadOnlyCollection<BsonDocument> otherEnabled,
        string? normalizedProtocol)
    {
        if (matchedExisting is null || matchedExisting.AsNullableBool("Enabled") != true)
            return false;
        if (disablePreviousOfferings && otherEnabled.Count > 0)
            return false;
        if (normalizedProtocol is not null
            && !string.Equals(matchedExisting.AsNullableString("Protocol")?.Trim(), normalizedProtocol, StringComparison.OrdinalIgnoreCase))
            return false;
        if (otherEnabled.Count == 0)
            return true;

        var strategy = CallTracePlanner.NormalizeStrategy(routingStrategy) ?? CallTracePlanner.StrategyPriority;
        return string.Equals(strategy, CallTracePlanner.StrategyPriority, StringComparison.Ordinal)
            && (matchedExisting.AsNullableInt("Priority") ?? 100) < otherEnabled.Min(x => x.AsNullableInt("Priority") ?? 100);
    }

    public static string? ValidateTargetOfferingHealth(BsonDocument? matchedExisting)
    {
        if (matchedExisting is null)
            return null;
        if ((matchedExisting.AsNullableInt("HealthStatus") ?? 0) == 2)
            return "目标线路当前处于熔断态（Unavailable），无法直接设为对照主力；请先在详情页核对上游并「手动恢复」该线路后再替换";
        return null;
    }

    /// <summary>检查兑换所别名的声明用途是否与目标逻辑模型用途冲突。</summary>
    public static string? ValidateExchangeModelTypeCompatibility(
        string logicalModelType,
        string targetKind,
        BsonDocument target,
        string? upstreamModelId)
    {
        if (!string.Equals(targetKind, "exchange", StringComparison.OrdinalIgnoreCase))
            return null;

        var effectiveAlias = ExchangeAliasPolicy.EffectiveAlias(target, upstreamModelId);
        if (effectiveAlias.Length == 0 || !target.TryGetValue("Models", out var modelsVal) || !modelsVal.IsBsonArray)
            return null;

        foreach (var entry in modelsVal.AsBsonArray)
        {
            if (!entry.IsBsonDocument) continue;
            var doc = entry.AsBsonDocument;
            var aliasId = doc.AsNullableString("ModelId")?.Trim() ?? string.Empty;
            if (!string.Equals(aliasId, effectiveAlias, StringComparison.OrdinalIgnoreCase)) continue;
            var declaredType = doc.AsNullableString("ModelType")?.Trim().ToLowerInvariant();
            if (!string.IsNullOrEmpty(declaredType)
                && !string.Equals(declaredType, logicalModelType.Trim().ToLowerInvariant(), StringComparison.OrdinalIgnoreCase))
            {
                return $"该转接上游别名「{effectiveAlias}」声明用途为 {declaredType}，与当前公开模型用途 {logicalModelType} 不匹配";
            }
            break;
        }
        return null;
    }

    public static async Task<(int StatusCode, string? ErrorCode, string? ErrorMessage, BatchReplaceUpstreamResult? Result)> ExecuteAsync(
        IMongoCollection<BsonDocument> gwLogicalModels,
        IMongoCollection<BsonDocument> gwModelOfferings,
        IMongoCollection<BsonDocument> gwModels,
        IMongoCollection<BsonDocument> gwModelExchanges,
        IMongoCollection<BsonDocument> gwPlatforms,
        string tenantId,
        BatchReplaceUpstreamRequest? body,
        CancellationToken ct = default)
    {
        if (body is null)
            return (400, "INVALID_INPUT", "缺少批量替换参数", null);

        var requestedIds = (body.LogicalModelIds ?? new())
            .Select(x => (x ?? string.Empty).Trim())
            .Where(x => x.Length > 0)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        if (requestedIds.Count == 0)
            return (400, "EMPTY_SELECTION", "请至少勾选一个要替换对照模型的公开模型", null);
        if (requestedIds.Count > MaxBatchSize)
            return (400, "TOO_MANY_ITEMS", $"单次批量替换最多支持 {MaxBatchSize} 个公开模型", null);

        var targetKind = (body.TargetKind ?? "model").Trim().ToLowerInvariant();
        var targetId = (body.TargetId ?? string.Empty).Trim();
        if (targetKind is not ("model" or "exchange") || targetId.Length == 0)
            return (400, "INVALID_TARGET", "必须选择有效的目标物理模型或转接上游", null);

        var fb = Builders<BsonDocument>.Filter;
        var target = targetKind == "model"
            ? await gwModels.Find(fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", targetId))).FirstOrDefaultAsync(ct)
            : await gwModelExchanges.Find(fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", targetId))).FirstOrDefaultAsync(ct);

        BsonDocument? targetPlatform = null;
        if (targetKind == "model" && !string.IsNullOrWhiteSpace(target?.AsNullableString("PlatformId")))
        {
            var platformId = target!.AsNullableString("PlatformId")!;
            targetPlatform = await gwPlatforms.Find(fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", platformId))).FirstOrDefaultAsync(ct);
        }

        var eligibilityRejection = OfferingTargetEligibility.Evaluate(targetKind, target, targetPlatform, body.UpstreamModelId);
        if (eligibilityRejection is { } rejection)
        {
            return (rejection.Code == "TARGET_NOT_FOUND" ? 404 : 409, rejection.Code, rejection.Message, null);
        }

        var eligibleTarget = target!;
        var targetUpstreamModel = OfferingIdentityPolicy.EffectiveUpstreamModelId(targetKind, eligibleTarget, body.UpstreamModelId);
        var targetProviderName = targetKind == "model"
            ? (targetPlatform?.AsNullableString("Name") ?? eligibleTarget.AsNullableString("PlatformId") ?? "未知上游")
            : (eligibleTarget.AsNullableString("Name") ?? targetId);
        var targetLabel = targetUpstreamModel.Length > 0
            ? $"{targetProviderName} · {targetUpstreamModel}"
            : targetProviderName;
        var normalizedProtocol = string.IsNullOrWhiteSpace(body.Protocol)
            ? null
            : body.Protocol.Trim().ToLowerInvariant();
        var explicitUpstreamValue = string.IsNullOrWhiteSpace(body.UpstreamModelId)
            ? BsonNull.Value
            : (BsonValue)body.UpstreamModelId.Trim();
        var dryRun = body.DryRun ?? true;
        var disablePrevious = body.DisablePreviousOfferings ?? true;

        var logicalDocs = await gwLogicalModels
            .Find(fb.And(fb.Eq("TenantId", tenantId), fb.In("_id", requestedIds)))
            .ToListAsync(ct);
        var logicalById = logicalDocs.ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);

        var allOfferings = logicalDocs.Count == 0
            ? new List<BsonDocument>()
            : await gwModelOfferings
                .Find(fb.And(
                    fb.Eq("TenantId", tenantId),
                    fb.In("LogicalModelId", logicalById.Keys),
                    fb.Not(fb.Exists("SupersededByOfferingId"))))
                .ToListAsync(ct);
        var offeringsByLogical = allOfferings
            .GroupBy(x => x.GetStringOrEmpty("LogicalModelId"), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.OrderBy(o => o.AsNullableInt("Priority") ?? 100).ToList(), StringComparer.Ordinal);

        var modelDocs = await gwModels.Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var modelById = modelDocs
            .Where(x => x.GetStringOrEmpty("_id").Length > 0)
            .ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
        var exchangeDocs = await gwModelExchanges.Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var exchangeById = exchangeDocs
            .Where(x => x.GetStringOrEmpty("_id").Length > 0)
            .ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
        var platformDocs = await gwPlatforms.Find(fb.Eq("TenantId", tenantId)).ToListAsync(ct);
        var platformById = platformDocs
            .Where(x => x.GetStringOrEmpty("_id").Length > 0)
            .ToDictionary(x => x.GetStringOrEmpty("_id"), StringComparer.Ordinal);
        bool TargetUsable(BsonDocument offering) => IsOfferingTargetUsable(offering, modelById, exchangeById, platformById);

        var items = new List<BatchReplaceUpstreamItemResult>();
        var now = DateTime.UtcNow;

        foreach (var logicalId in requestedIds)
        {
            if (!logicalById.TryGetValue(logicalId, out var logical))
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = logicalId,
                    Name = logicalId,
                    Status = "skipped",
                    Action = "skip",
                    Reason = "公开模型不存在或不属于当前租户",
                });
                continue;
            }

            var publicId = logical.GetStringOrEmpty("PublicId");
            var name = logical.GetStringOrEmpty("Name");
            var modelType = logical.GetStringOrEmpty("ModelType");
            var existing = offeringsByLogical.TryGetValue(logicalId, out var list) ? list : new List<BsonDocument>();

            var routingStrategy = CallTracePlanner.NormalizeStrategy(logical.AsNullableString("RoutingStrategy"))
                ?? CallTracePlanner.StrategyPriority;

            // 依据共享路由判据计算当前对照主上游模型，供预览对比展示。
            var currentPrimary = SelectCurrentPrimaryOffering(routingStrategy, existing, TargetUsable);
            var oldPrimaryModel = DescribeOfferingModel(currentPrimary, modelById, exchangeById);
            var catalogTier = GatewayModelCatalogPolicy.ClassifyTier(
                logical.AsNullableString("CatalogTier"),
                publicId,
                logical.AsNullableString("IdentityKind"),
                logical.AsNullableBool("IsDefaultForType") == true,
                oldPrimaryModel);
            var boundCallers = logical.AsStringList("DefaultForAppCallerCodes").Count;
            var isDefault = logical.AsNullableBool("IsDefaultForType") == true;

            var exchangeCompatError = ValidateExchangeModelTypeCompatibility(modelType, targetKind, eligibleTarget, body.UpstreamModelId);
            if (exchangeCompatError is not null)
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = "skipped",
                    Action = "skip",
                    Reason = exchangeCompatError,
                });
                continue;
            }

            var asrError = AsrOfferingContractPolicy.Validate(
                modelType,
                targetKind,
                AsrOfferingContractPolicy.ResolvePhysicalModel(
                    body.UpstreamModelId,
                    eligibleTarget.AsNullableString("ModelName"),
                    eligibleTarget.AsNullableString("ModelId")),
                endpointPath: null,
                normalizedProtocol ?? eligibleTarget.AsNullableString("Protocol"),
                targetPlatform?.AsNullableString("PlatformType"));
            if (asrError is not null)
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = "skipped",
                    Action = "skip",
                    Reason = asrError,
                });
                continue;
            }

            // 查找是否已绑定相同上游（复用 OfferingIdentityPolicy 口径）。
            var matchedExisting = await gwModelOfferings.Find(fb.And(
                fb.Eq("TenantId", tenantId),
                fb.Eq("LogicalModelId", logicalId),
                fb.Eq("TargetKind", targetKind),
                fb.Eq("TargetId", targetId),
                OfferingIdentityPolicy.SameUpstreamFilter(targetKind, eligibleTarget, body.UpstreamModelId),
                fb.Not(fb.Exists("SupersededByOfferingId")))).FirstOrDefaultAsync(ct);

            var matchedId = matchedExisting?.GetStringOrEmpty("_id");
            var healthError = ValidateTargetOfferingHealth(matchedExisting);
            if (healthError is not null)
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = "skipped",
                    Action = "skip",
                    Reason = healthError,
                });
                continue;
            }
            var otherEnabled = existing
                .Where(x => x.AsNullableBool("Enabled") == true
                    && !string.Equals(x.GetStringOrEmpty("_id"), matchedId, StringComparison.Ordinal))
                .ToList();
            var targetPriority = ComputeTargetPriority(body.Priority, disablePrevious, existing, matchedId);
            var standbyError = ValidatePostReplacePrimary(routingStrategy, disablePrevious, matchedExisting, otherEnabled, targetPriority, TargetUsable);
            if (standbyError is not null)
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = "skipped",
                    Action = "skip",
                    Reason = standbyError,
                });
                continue;
            }
            var action = matchedExisting is not null ? "promote_existing" : "create_and_promote";

            // 已是唯一启用的主线路（且满足目标协议与优先级要求），归为 noop。
            var alreadyPrimaryAndClean = IsAlreadyPrimaryAndClean(
                matchedExisting,
                routingStrategy,
                disablePrevious,
                otherEnabled,
                normalizedProtocol);

            if (alreadyPrimaryAndClean)
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    DisabledOfferingCount = 0,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = dryRun ? "unchanged" : "unchanged",
                    Action = "noop",
                    Reason = "当前主线路已是目标模型，无需重复修改",
                });
                continue;
            }

            if (dryRun)
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    DisabledOfferingCount = disablePrevious ? otherEnabled.Count : 0,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = "planned",
                    Action = action,
                    Reason = action == "promote_existing"
                        ? (disablePrevious && otherEnabled.Count > 0
                            ? $"启用并置顶既有目标线路（P{targetPriority}），同时停用 {otherEnabled.Count} 条旧线路"
                            : $"启用并置顶既有目标线路（P{targetPriority}），保留旧线路作备")
                        : (disablePrevious && otherEnabled.Count > 0
                            ? $"新增目标线路（P{targetPriority}），同时停用 {otherEnabled.Count} 条旧线路"
                            : $"新增目标线路（P{targetPriority}），保留旧线路作备"),
                });
                continue;
            }

            var targetWritten = false;
            try
            {
                string activeOfferingId;
                if (matchedExisting is not null)
                {
                    activeOfferingId = matchedId!;
                    // 不强行重置 HealthStatus / ConsecutiveFailures，避免熔断线路绕过半开试探恢复机制。
                    var upd = Builders<BsonDocument>.Update
                        .Set("Enabled", true)
                        .Set("Priority", targetPriority)
                        .Set("UpdatedAt", now);
                    if (normalizedProtocol is not null)
                        upd = upd.Set("Protocol", normalizedProtocol);
                    var updateRes = await gwModelOfferings.UpdateOneAsync(
                        fb.And(
                            fb.Eq("TenantId", tenantId),
                            fb.Eq("_id", activeOfferingId),
                            fb.Not(fb.Exists("SupersededByOfferingId"))),
                        upd,
                        cancellationToken: ct);
                    if (updateRes.MatchedCount == 0)
                    {
                        items.Add(new BatchReplaceUpstreamItemResult
                        {
                            LogicalModelId = logicalId,
                            PublicId = publicId,
                            Name = name,
                            ModelType = modelType,
                            CatalogTier = catalogTier,
                            PreviousUpstreamModel = oldPrimaryModel,
                            TargetUpstreamModel = targetUpstreamModel,
                            BoundCallerCount = boundCallers,
                            IsDefaultForType = isDefault,
                            Status = "failed",
                            Action = action,
                            Reason = "目标线路已不存在或已被并发修改，未停用旧线路，请刷新后重试",
                        });
                        continue;
                    }
                }
                else
                {
                    activeOfferingId = $"gw-offering-{Guid.NewGuid():N}";
                    var doc = new BsonDocument
                    {
                        { "_id", activeOfferingId },
                        { "TenantId", tenantId },
                        { "LogicalModelId", logicalId },
                        { "TargetKind", targetKind },
                        { "TargetId", targetId },
                        { "UpstreamModelId", explicitUpstreamValue },
                        { "Protocol", normalizedProtocol is null ? BsonNull.Value : (BsonValue)normalizedProtocol },
                        { "EndpointPath", BsonNull.Value },
                        { "Priority", targetPriority },
                        { "Weight", 100 },
                        { "Enabled", true },
                        { "HealthStatus", 0 },
                        { "ConsecutiveFailures", 0 },
                        { "ConsecutiveSuccesses", 0 },
                        { "MaxConcurrency", BsonNull.Value },
                        { "RateLimitPerMinute", BsonNull.Value },
                        { "Notes", $"一键批量替换自 {oldPrimaryModel ?? "无主线路"}" },
                        { "CreatedAt", now },
                        { "UpdatedAt", now },
                    };
                    await gwModelOfferings.InsertOneAsync(doc, cancellationToken: ct);
                }
                targetWritten = true;

                var disabledCount = 0;
                if (disablePrevious && otherEnabled.Count > 0)
                {
                    var otherIds = otherEnabled.Select(x => x.GetStringOrEmpty("_id")).ToList();
                    var disableRes = await gwModelOfferings.UpdateManyAsync(
                        fb.And(fb.Eq("TenantId", tenantId), fb.In("_id", otherIds)),
                        Builders<BsonDocument>.Update.Set("Enabled", false).Set("UpdatedAt", now),
                        cancellationToken: ct);
                    disabledCount = (int)disableRes.ModifiedCount;
                }
                else if (!disablePrevious && otherEnabled.Count > 0)
                {
                    // 保留旧线路作备时，把任何优先级 <= targetPriority 的旧线路顺移，确保新线路严格居于队首。
                    var collidingIds = otherEnabled
                        .Where(x => (x.AsNullableInt("Priority") ?? 100) <= targetPriority)
                        .Select(x => x.GetStringOrEmpty("_id"))
                        .ToList();
                    if (collidingIds.Count > 0)
                    {
                        await gwModelOfferings.UpdateManyAsync(
                            fb.And(fb.Eq("TenantId", tenantId), fb.In("_id", collidingIds)),
                            Builders<BsonDocument>.Update
                                .Set("Priority", Math.Min(10000, targetPriority + 10))
                                .Set("UpdatedAt", now),
                            cancellationToken: ct);
                    }
                }

                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    OfferingId = activeOfferingId,
                    DisabledOfferingCount = disabledCount,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = "replaced",
                    Action = action,
                    Reason = disablePrevious && disabledCount > 0
                        ? $"已切换至 {targetUpstreamModel}（P{targetPriority}），并停用 {disabledCount} 条旧线路"
                        : $"已切换至 {targetUpstreamModel}（P{targetPriority}），旧线路已保留作备",
                });
            }
            catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = "failed",
                    Action = action,
                    Reason = "并发写入或旧版唯一索引冲突，请刷新后重试",
                });
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                items.Add(new BatchReplaceUpstreamItemResult
                {
                    LogicalModelId = logicalId,
                    PublicId = publicId,
                    Name = name,
                    ModelType = modelType,
                    CatalogTier = catalogTier,
                    PreviousUpstreamModel = oldPrimaryModel,
                    TargetUpstreamModel = targetUpstreamModel,
                    BoundCallerCount = boundCallers,
                    IsDefaultForType = isDefault,
                    Status = "failed",
                    Action = action,
                    Reason = targetWritten
                        ? "目标线路已写入，但旧线路停用或优先级调整未完成，请刷新核对线路状态"
                        : "目标线路写入失败，请刷新后重试",
                });
            }
        }

        var result = new BatchReplaceUpstreamResult
        {
            DryRun = dryRun,
            TargetKind = targetKind,
            TargetId = targetId,
            TargetLabel = targetLabel,
            TargetProviderName = targetProviderName,
            TargetUpstreamModel = targetUpstreamModel,
            DisablePreviousOfferings = disablePrevious,
            PlannedCount = items.Count(x => x.Status == "planned"),
            ReplacedCount = items.Count(x => x.Status == "replaced"),
            UnchangedCount = items.Count(x => x.Status == "unchanged"),
            SkippedCount = items.Count(x => x.Status == "skipped"),
            FailedCount = items.Count(x => x.Status == "failed"),
            Items = items,
        };
        return (200, null, null, result);
    }

    private static string? DescribeOfferingModel(
        BsonDocument? offering,
        IReadOnlyDictionary<string, BsonDocument> modelById,
        IReadOnlyDictionary<string, BsonDocument> exchangeById)
    {
        if (offering is null) return null;
        var kind = offering.AsNullableString("TargetKind") ?? "model";
        var targetId = offering.GetStringOrEmpty("TargetId");
        var explicitId = offering.AsNullableString("UpstreamModelId");
        BsonDocument? target = null;
        if (string.Equals(kind, "exchange", StringComparison.OrdinalIgnoreCase))
            exchangeById.TryGetValue(targetId, out target);
        else
            modelById.TryGetValue(targetId, out target);

        var resolved = OfferingIdentityPolicy.EffectiveUpstreamModelId(kind, target, explicitId);
        return resolved.Length > 0 ? resolved : target?.AsNullableString("Name") ?? targetId;
    }
}
