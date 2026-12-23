using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services;

/// <summary>
/// 业务侧模型目录适配器。
///
/// 模型池路由已经退场，业务选择器必须与运行时解析器读取同一份对外逻辑模型目录。
/// 这里保留旧 DTO 只是为了兼容尚未迁移的 Controller 和前端，不能再自行查询 MAP 的
/// <c>model_groups</c> / <c>llm_models</c>；否则页面会继续展示运行时已经不认识的旧成员名。
/// </summary>
public class ModelPoolQueryService : IModelPoolQueryService
{
    private readonly ILlmGateway _gateway;

    public ModelPoolQueryService(ILlmGateway gateway)
    {
        _gateway = gateway;
    }

    public async Task<List<ModelPoolForAppResult>> GetModelPoolsAsync(
        string? appCallerCode, string modelType, CancellationToken ct = default)
    {
        var requestedCaller = appCallerCode?.Trim();
        var catalogCaller = string.IsNullOrWhiteSpace(requestedCaller)
            ? ResolveRegisteredCatalogCaller(modelType)
            : requestedCaller;
        var available = await _gateway.GetAvailablePoolsAsync(
            catalogCaller,
            modelType,
            ct);
        if (string.IsNullOrWhiteSpace(appCallerCode))
        {
            available = available.Where(pool => pool.IsDefaultForType).ToList();
        }
        else
        {
            available = CollapseDuplicatePhysicalOfferings(available);
        }
        return available
            .Select(pool => MapToResult(pool, modelType))
            .OrderByDescending(pool => pool.IsDefault)
            .ThenBy(pool => pool.Priority)
            .ThenBy(pool => pool.Code, StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>
    /// 面向业务下拉选择器的同物理线路收敛：
    /// 当 stable 语义角色模型（如 image-quality）升级指向某个 fixed 版本模型或历史迁移遗留池
    /// （如 default-generation）同源的物理上游线路时，自动保留高优先级代表项并折叠重复包装，
    /// 避免同一上游在用户选择器里重复出现，也无需人工每次模型升级去后台手动开关。
    /// 不改变网关按显式 PublicId / Alias 的运行时点名解析，也不隐藏 Unavailable 故障模型。
    /// </summary>
    internal static List<AvailableModelPool> CollapseDuplicatePhysicalOfferings(
        IReadOnlyList<AvailableModelPool> pools)
    {
        if (pools.Count <= 1) return pools.ToList();

        var claimedPhysicalKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var keptIds = new HashSet<AvailableModelPool>(ReferenceEqualityComparer.Instance);

        // 1. 默认项无条件保留（既保证与运行时默认严格一致，也不掩盖潜在的多默认异常）；
        //    但仅当默认项自身处于可用健康态（Healthy / Degraded）时才占领该物理线路，避免故障默认项遮蔽同物理线路下健康的候选包装项。
        foreach (var pool in pools.Where(p => p.IsDefault))
        {
            keptIds.Add(pool);
            if (HealthRank(pool) > 0)
            {
                foreach (var key in ExtractPhysicalKeys(pool))
                {
                    claimedPhysicalKeys.Add(key);
                }
            }
        }

        // 2. 无物理线路元数据的条目（如 Unavailable 未解析出候选或单测桩）原样保留，绝不吞掉故障告警。
        foreach (var pool in pools.Where(p => !p.IsDefault && ExtractPhysicalKeys(p).Count == 0))
        {
            keptIds.Add(pool);
        }

        // 3. 其余带物理线路的候选按代表优先级确定性排序：
        //    首先保证可用线路（Healthy / Degraded）始终优先于 Unavailable，避免故障包装项遮蔽同物理线路的健康供给；
        //    同样可用时再按类型默认、专属绑定、stable 角色模型与非遗留桥接池收敛。
        var candidates = pools
            .Where(p => !p.IsDefault && ExtractPhysicalKeys(p).Count > 0)
            .OrderByDescending(p => HealthRank(p) > 0)
            .ThenByDescending(p => p.IsDefaultForType)
            .ThenByDescending(p => p.IsDedicated)
            .ThenByDescending(IsStableRoleModel)
            .ThenByDescending(p => !IsLegacyDefaultPoolBridge(p))
            .ThenByDescending(IsSemanticRoleAlias)
            .ThenByDescending(HealthRank)
            .ThenBy(p => p.Priority)
            .ThenBy(p => p.Code, StringComparer.Ordinal);

        foreach (var pool in candidates)
        {
            var keys = ExtractPhysicalKeys(pool);
            if (keys.Any(claimedPhysicalKeys.Contains))
                continue;

            keptIds.Add(pool);
            foreach (var key in keys)
            {
                claimedPhysicalKeys.Add(key);
            }
        }

        return pools.Where(keptIds.Contains).ToList();
    }

    private static List<string> ExtractPhysicalKeys(AvailableModelPool pool)
        => pool.Models
            .Where(m => !string.IsNullOrWhiteSpace(m.ActualPlatformId)
                && !string.IsNullOrWhiteSpace(m.ActualModelId))
            .Select(m => $"{m.ActualPlatformId!.Trim()}\u001f{m.ActualModelId!.Trim()}")
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

    private static bool IsStableRoleModel(AvailableModelPool pool)
        => string.Equals(pool.IdentityKind?.Trim(), "stable", StringComparison.OrdinalIgnoreCase);

    private static bool IsLegacyDefaultPoolBridge(AvailableModelPool pool)
        => !pool.IsDefault
           && !pool.IsDefaultForType
           && (pool.LegacyPoolIds.Count > 0
               || pool.Code.StartsWith("default-", StringComparison.OrdinalIgnoreCase));

    private static bool IsSemanticRoleAlias(AvailableModelPool pool)
    {
        var primaryActualModel = pool.Models.FirstOrDefault()?.ActualModelId?.Trim();
        if (string.IsNullOrWhiteSpace(primaryActualModel)) return false;
        return !string.Equals(pool.Code?.Trim(), primaryActualModel, StringComparison.OrdinalIgnoreCase);
    }

    private static int HealthRank(AvailableModelPool pool)
    {
        var status = pool.Models.FirstOrDefault()?.HealthStatus;
        if (string.Equals(status, "Healthy", StringComparison.OrdinalIgnoreCase)) return 2;
        if (string.Equals(status, "Degraded", StringComparison.OrdinalIgnoreCase)) return 1;
        return 0;
    }

    internal static string ResolveRegisteredCatalogCaller(string modelType)
    {
        var systemCatalogCaller = modelType switch
        {
            ModelTypes.Chat => AppCallerRegistry.System.HealthProbe.Chat,
            ModelTypes.Intent => AppCallerRegistry.System.HealthProbe.Intent,
            ModelTypes.Vision => AppCallerRegistry.System.HealthProbe.Vision,
            ModelTypes.ImageGen => AppCallerRegistry.System.HealthProbe.Generation,
            _ => null,
        };
        if (systemCatalogCaller is not null)
            return systemCatalogCaller;

        var caller = AppCallerRegistrationService.GetAllDefinitions()
            .Where(definition => definition.ModelTypes.Contains(modelType, StringComparer.OrdinalIgnoreCase))
            .OrderBy(definition => definition.Priority)
            .ThenBy(definition => definition.AppCode, StringComparer.Ordinal)
            .Select(definition => definition.AppCode)
            .FirstOrDefault();
        return caller ?? throw new InvalidOperationException($"没有注册支持 {modelType} 的目录调用方。");
    }

    internal static ModelPoolForAppResult MapToResult(AvailableModelPool pool, string modelType)
    {
        return new ModelPoolForAppResult
        {
            Id = pool.Id,
            Name = pool.Name,
            Code = pool.Code,
            Aliases = [.. pool.Aliases],
            LegacyPoolIds = [.. pool.LegacyPoolIds],
            Priority = pool.Priority,
            ModelType = modelType,
            IsDefaultForType = pool.IsDefaultForType,
            Description = pool.Description,
            Models = pool.Models.Select(model => new ModelPoolModelItem
            {
                ModelId = model.ModelId,
                PlatformId = model.PlatformId,
                ActualModelId = model.ActualModelId,
                ActualPlatformId = model.ActualPlatformId,
                Priority = model.Priority,
                HealthStatus = model.HealthStatus,
                IsRecoveryProbeAvailable = model.IsRecoveryProbeAvailable,
            }).ToList(),
            ResolutionType = pool.ResolutionType,
            IsDedicated = pool.IsDedicated,
            IsDefault = pool.IsDefault,
            IsLegacy = string.Equals(pool.ResolutionType, "DirectModel", StringComparison.Ordinal),
            AverageDurationMs = pool.AverageDurationMs,
            RecentTenRequests = pool.RecentTenRequests,
            RecentTenSuccessRatePercent = pool.RecentTenSuccessRatePercent,
            Capabilities = pool.Capabilities.ToList(),
        };
    }
}
