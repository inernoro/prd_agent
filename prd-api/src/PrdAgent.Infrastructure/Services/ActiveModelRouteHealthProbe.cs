using Microsoft.Extensions.Configuration;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;

namespace PrdAgent.Infrastructure.Services;

/// <summary>
/// 全量在用业务逻辑模型线路内生健康探针（零模型调用成本 + 单飞内存缓存）。
///
/// 替代依赖外部个人电脑定时跑脚本的 active-models-48h 巡检：
/// 1. 绝不向任何上游模型供应商发起真实推理/生图/语音请求，避免后台并发探测产生模型账单；
/// 2. 直接核查本租户已绑定业务（IsDefaultForType / DefaultForAppCallerCodes / AllowedAppCallerCodes）
///    的所有启用逻辑模型是否至少拥有一条未熔断（非 Unavailable）且目标物理模型/平台/Exchange
///    及名录门均实际可路由的启用供给线路；
/// 3. 内置 60 秒内存快照缓存与 SemaphoreSlim 单飞锁，并发到达的多路监控探针共享同一次轻量查询。
/// </summary>
public sealed class ActiveModelRouteHealthProbe
{
    public const int UnknownFailureSentinel = 9999;
    private static readonly TimeSpan DefaultCacheTtl = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan DefaultQueryBudget = TimeSpan.FromSeconds(2);

    private readonly Func<CancellationToken, Task<(IReadOnlyList<LogicalModelRouteItem> Models, IReadOnlyList<OfferingRouteItem> Offerings)>> _loader;
    private readonly Func<DateTime> _clock;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private ActiveModelRouteHealthResult? _cached;
    private DateTime _cachedAtUtc;

    public ActiveModelRouteHealthProbe(
        LlmGatewayDataContext gatewayDb,
        IConfiguration configuration)
        : this(
            ct => LoadFromMongoAsync(gatewayDb, configuration, ResolveTenantId(configuration), ct),
            () => DateTime.UtcNow)
    {
    }

    internal ActiveModelRouteHealthProbe(
        Func<CancellationToken, Task<(IReadOnlyList<LogicalModelRouteItem> Models, IReadOnlyList<OfferingRouteItem> Offerings)>> loader,
        Func<DateTime>? clock = null)
    {
        _loader = loader;
        _clock = clock ?? (() => DateTime.UtcNow);
    }

    public async Task<ActiveModelRouteHealthResult> CheckAsync(
        TimeSpan? maxAge = null,
        TimeSpan? budget = null,
        CancellationToken cancellationToken = default)
    {
        var ttl = maxAge ?? DefaultCacheTtl;
        var timeout = budget ?? DefaultQueryBudget;
        var now = _clock();

        var snapshot = _cached;
        if (snapshot is not null && now - _cachedAtUtc < ttl)
        {
            return snapshot;
        }

        await _gate.WaitAsync(cancellationToken);
        try
        {
            now = _clock();
            snapshot = _cached;
            if (snapshot is not null && now - _cachedAtUtc < ttl)
            {
                return snapshot;
            }

            using var budgetCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            budgetCts.CancelAfter(timeout);

            var (models, offerings) = await _loader(budgetCts.Token);
            var evaluated = Evaluate(models, offerings);
            _cached = evaluated;
            _cachedAtUtc = _clock();
            return evaluated;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            // 读取网关库超时或异常时落在失败侧哨兵，绝不假绿；同样做短缓存防止数据库抖动时并发放大。
            var failed = new ActiveModelRouteHealthResult(
                UnknownFailureSentinel,
                0,
                0,
                $"读取在用模型线路健康状态失败：{ex.GetType().Name}",
                [$"PROBE_{ex.GetType().Name.ToUpperInvariant()}"]);
            _cached = failed;
            _cachedAtUtc = _clock();
            return failed;
        }
        finally
        {
            _gate.Release();
        }
    }

    public static ActiveModelRouteHealthResult Evaluate(
        IReadOnlyList<LogicalModelRouteItem> enabledModels,
        IReadOnlyList<OfferingRouteItem> enabledOfferings)
    {
        if (enabledModels.Count == 0)
        {
            return new ActiveModelRouteHealthResult(
                UnknownFailureSentinel,
                0,
                0,
                "网关中没有任何启用的逻辑模型，无法确认在用业务模型可用",
                ["LOGICAL_CATALOG_EMPTY"]);
        }

        var activeModels = enabledModels
            .Where(m => m.IsBusinessBound)
            .OrderBy(m => m.ModelType, StringComparer.Ordinal)
            .ThenBy(m => m.PublicId, StringComparer.Ordinal)
            .ToList();

        if (activeModels.Count == 0)
        {
            return new ActiveModelRouteHealthResult(
                UnknownFailureSentinel,
                0,
                0,
                "没有任何绑定默认或业务调用方的在用逻辑模型",
                ["ACTIVE_BOUND_MODELS_EMPTY"]);
        }

        var offeringsByLogicalId = enabledOfferings
            .GroupBy(o => o.LogicalModelId, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        var failures = new List<string>();
        foreach (var model in activeModels)
        {
            var routes = offeringsByLogicalId.GetValueOrDefault(model.Id);
            if (routes is null || routes.Count == 0)
            {
                failures.Add($"{model.PublicId}:NO_ENABLED_OFFERING");
                continue;
            }

            var healthyRoutes = routes.Where(o => o.HealthStatus != ModelHealthStatus.Unavailable).ToList();
            if (healthyRoutes.Count == 0)
            {
                failures.Add($"{model.PublicId}:ALL_OFFERINGS_UNAVAILABLE");
                continue;
            }

            if (!healthyRoutes.Any(o => o.TargetRoutable))
            {
                failures.Add($"{model.PublicId}:ALL_TARGETS_UNROUTABLE");
            }
        }

        var modalities = activeModels
            .Select(m => m.ModelType)
            .Where(t => !string.IsNullOrWhiteSpace(t))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Count();

        var output = failures.Count == 0
            ? $"{modalities} 类模态共 {activeModels.Count} 个在用业务逻辑模型均有可用上游线路（零模型调用开销自检）"
            : $"有 {failures.Count} 个在用业务逻辑模型无可用上游线路：{string.Join("、", failures.Take(5))}";

        return new ActiveModelRouteHealthResult(
            failures.Count,
            activeModels.Count,
            modalities,
            output,
            failures);
    }

    /// <summary>
    /// 复用与 ModelResolver / GatewayServingReadinessProbe 一致的目标可路由性判据：
    /// - exchange 线路：目标 ModelExchange 启用、声明且启用了实际别名，并通过名录门；
    /// - 物理模型线路：目标物理模型启用、其所属平台启用，且有效上游模型名通过名录门。
    /// </summary>
    internal static bool IsOfferingTargetRoutable(
        GatewayModelOffering offering,
        IReadOnlyDictionary<string, BsonDocument> enabledOfferingModelById,
        IReadOnlySet<string> enabledPlatformIds,
        IReadOnlyDictionary<string, ModelExchange> enabledExchangeById,
        IReadOnlyList<BsonDocument> namedPhysicalDocs,
        bool catalogGateEnforces)
    {
        if (string.Equals(offering.TargetKind, "exchange", StringComparison.OrdinalIgnoreCase))
        {
            return !string.IsNullOrWhiteSpace(offering.TargetId)
                   && enabledExchangeById.TryGetValue(offering.TargetId, out var exchange)
                   && GatewayCatalogGate.ExchangeRoutePasses(exchange, offering.UpstreamModelId, catalogGateEnforces);
        }

        if (string.IsNullOrWhiteSpace(offering.TargetId)
            || !enabledOfferingModelById.TryGetValue(offering.TargetId, out var target))
        {
            return false;
        }

        var targetPlatformId = target.GetValue("PlatformId", BsonNull.Value) is { IsString: true } p
            ? p.AsString
            : string.Empty;
        if (targetPlatformId.Length == 0 || !enabledPlatformIds.Contains(targetPlatformId))
        {
            return false;
        }

        string EffectiveUpstreamName(GatewayModelOffering route)
            => !string.IsNullOrWhiteSpace(route.UpstreamModelId)
                ? route.UpstreamModelId.Trim()
                : enabledOfferingModelById.TryGetValue(route.TargetId ?? string.Empty, out var modelDoc)
                  && modelDoc.GetValue("ModelName", BsonNull.Value) is { IsString: true } name
                    ? name.AsString
                    : string.Empty;

        var effective = EffectiveUpstreamName(offering);
        var sameName = GatewayCatalogGate.SelectSameNameDocs(namedPhysicalDocs, effective, targetPlatformId);
        return GatewayCatalogGate.PhysicalRoutePasses(effective, sameName, catalogGateEnforces);
    }

    internal static List<LogicalModelRouteItem> MapLogicalModels(IEnumerable<GatewayLogicalModel> enabledLogicalModels)
        => enabledLogicalModels
            .Select(x => new LogicalModelRouteItem(
                x.Id,
                x.PublicId,
                x.ModelType,
                x.IsDefaultForType
                || (x.DefaultForAppCallerCodes?.Count ?? 0) > 0
                || (x.AllowedAppCallerCodes?.Count ?? 0) > 0))
            .ToList();

    private static string ResolveTenantId(IConfiguration configuration)
        => configuration["LlmGateway:InternalTenantId"]?.Trim() is { Length: > 0 } tenantId
            ? tenantId
            : GatewayTenantDefaults.InternalTenantId;

    private static async Task<(IReadOnlyList<LogicalModelRouteItem> Models, IReadOnlyList<OfferingRouteItem> Offerings)> LoadFromMongoAsync(
        LlmGatewayDataContext gatewayDb,
        IConfiguration configuration,
        string tenantId,
        CancellationToken ct)
    {
        var db = gatewayDb.Context.Database;
        var logicalCollection = db.GetCollection<GatewayLogicalModel>("llmgw_logical_models");
        var offeringCollection = db.GetCollection<GatewayModelOffering>("llmgw_model_offerings");
        var platformCollection = db.GetCollection<LLMPlatform>("llmgw_platforms");
        var exchangeCollection = db.GetCollection<ModelExchange>("llmgw_model_exchanges");
        var physicalModelCollection = db.GetCollection<BsonDocument>("llmgw_models");

        // 与 GatewayServingReadinessProbe / ModelResolver 一致：先在服务端按租户与启用态取回逻辑模型实体，
        // 再在进程内计算绑定标记。不在 Mongo find projection 中对 DefaultForAppCallerCodes /
        // AllowedAppCallerCodes 调用 .Count（LINQ3 会下推为 $size，遇到存量缺省字段文档会抛 MongoCommandException）。
        var enabledLogicalModels = await logicalCollection
            .Find(Builders<GatewayLogicalModel>.Filter.And(
                Builders<GatewayLogicalModel>.Filter.Eq(x => x.TenantId, tenantId),
                Builders<GatewayLogicalModel>.Filter.Eq(x => x.Enabled, true)))
            .ToListAsync(ct);
        var models = MapLogicalModels(enabledLogicalModels);

        if (models.Count == 0)
        {
            return (models, []);
        }

        var ids = models.Where(m => m.IsBusinessBound).Select(m => m.Id).ToList();
        if (ids.Count == 0)
        {
            return (models, []);
        }

        var rawOfferings = await offeringCollection
            .Find(Builders<GatewayModelOffering>.Filter.And(
                Builders<GatewayModelOffering>.Filter.Eq(x => x.TenantId, tenantId),
                Builders<GatewayModelOffering>.Filter.In(x => x.LogicalModelId, ids),
                Builders<GatewayModelOffering>.Filter.Eq(x => x.Enabled, true)))
            .ToListAsync(ct);

        if (rawOfferings.Count == 0)
        {
            return (models, []);
        }

        var catalogGateEnforces = await GatewayCatalogGate.EnforcesAsync(configuration, db, ct);
        var enabledPlatformIds = (await platformCollection
                .Find(Builders<LLMPlatform>.Filter.And(
                    Builders<LLMPlatform>.Filter.Eq("TenantId", tenantId),
                    Builders<LLMPlatform>.Filter.Eq(x => x.Enabled, true)))
                .Project(x => x.Id)
                .ToListAsync(ct))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        var exchangeTargetIds = rawOfferings
            .Where(x => string.Equals(x.TargetKind, "exchange", StringComparison.OrdinalIgnoreCase))
            .Select(x => x.TargetId)
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Distinct(StringComparer.Ordinal)
            .ToList();
        var enabledExchanges = exchangeTargetIds.Count == 0
            ? []
            : await exchangeCollection
                .Find(Builders<ModelExchange>.Filter.And(
                    Builders<ModelExchange>.Filter.Eq("TenantId", tenantId),
                    Builders<ModelExchange>.Filter.In(x => x.Id, exchangeTargetIds),
                    Builders<ModelExchange>.Filter.Eq(x => x.Enabled, true)))
                .ToListAsync(ct);
        var enabledExchangeById = enabledExchanges
            .Where(x => !string.IsNullOrWhiteSpace(x.Id))
            .GroupBy(x => x.Id, StringComparer.Ordinal)
            .ToDictionary(x => x.Key, x => x.First(), StringComparer.Ordinal);

        var modelTargetIds = rawOfferings
            .Where(x => !string.Equals(x.TargetKind, "exchange", StringComparison.OrdinalIgnoreCase))
            .Select(x => x.TargetId)
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Distinct(StringComparer.Ordinal)
            .ToList();
        var enabledOfferingModels = modelTargetIds.Count == 0
            ? []
            : await physicalModelCollection
                .Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                    Builders<BsonDocument>.Filter.In("_id", modelTargetIds),
                    Builders<BsonDocument>.Filter.Eq("Enabled", true)))
                .ToListAsync(ct);
        var enabledOfferingModelById = enabledOfferingModels
            .Where(x => x.GetValue("_id", BsonNull.Value) is { IsString: true })
            .GroupBy(x => x.GetValue("_id").AsString, StringComparer.Ordinal)
            .ToDictionary(x => x.Key, x => x.First(), StringComparer.Ordinal);

        string EffectiveUpstreamName(GatewayModelOffering route)
            => !string.IsNullOrWhiteSpace(route.UpstreamModelId)
                ? route.UpstreamModelId.Trim()
                : enabledOfferingModelById.TryGetValue(route.TargetId ?? string.Empty, out var target)
                  && target.GetValue("ModelName", BsonNull.Value) is { IsString: true } name
                    ? name.AsString
                    : string.Empty;

        var effectiveUpstreamNames = rawOfferings
            .Where(x => !string.Equals(x.TargetKind, "exchange", StringComparison.OrdinalIgnoreCase)
                        && x.HealthStatus != ModelHealthStatus.Unavailable)
            .Select(EffectiveUpstreamName)
            .Where(x => x.Length > 0)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        var namedPhysicalDocs = catalogGateEnforces && effectiveUpstreamNames.Count > 0
            ? await physicalModelCollection
                .Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                    GatewayCatalogGate.SameNameBatchFilter(effectiveUpstreamNames)))
                .ToListAsync(ct)
            : [];

        var offerings = rawOfferings
            .Select(o => new OfferingRouteItem(
                o.LogicalModelId,
                o.HealthStatus,
                o.HealthStatus != ModelHealthStatus.Unavailable
                && IsOfferingTargetRoutable(
                    o,
                    enabledOfferingModelById,
                    enabledPlatformIds,
                    enabledExchangeById,
                    namedPhysicalDocs,
                    catalogGateEnforces)))
            .ToList();

        return (models, offerings);
    }
}

public sealed record LogicalModelRouteItem(
    string Id,
    string PublicId,
    string ModelType,
    bool IsBusinessBound);

public sealed record OfferingRouteItem(
    string LogicalModelId,
    ModelHealthStatus HealthStatus,
    bool TargetRoutable = true);

public sealed record ActiveModelRouteHealthResult(
    int FailureCount,
    int ActiveModelCount,
    int ModalityCount,
    string Output,
    IReadOnlyList<string> Failures);
