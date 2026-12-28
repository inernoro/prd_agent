using System.Text.Json;
using System.Text.Json.Nodes;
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

    public Task<List<ModelPoolForAppResult>> GetModelPoolsAsync(
        string? appCallerCode, string modelType, CancellationToken ct = default)
        => QueryModelPoolsCoreAsync(appCallerCode, modelType, collapseDuplicateOfferings: true, ct);

    public Task<List<ModelPoolForAppResult>> GetAuthoritativeModelPoolsAsync(
        string? appCallerCode, string modelType, CancellationToken ct = default)
        => QueryModelPoolsCoreAsync(appCallerCode, modelType, collapseDuplicateOfferings: false, ct);

    private async Task<List<ModelPoolForAppResult>> QueryModelPoolsCoreAsync(
        string? appCallerCode,
        string modelType,
        bool collapseDuplicateOfferings,
        CancellationToken ct)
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
        else if (collapseDuplicateOfferings)
        {
            available = CollapseDuplicatePhysicalOfferings(available, modelType);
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
    /// 被折叠条目的 Id / LegacyPoolIds 与 Code / Aliases 会并入展示代表项的 LegacyPoolIds 与 Aliases，
    /// 供前端选择器（selectionIds/aliases）在同源期间平滑匹配已保存的 fixed 偏好；
    /// 后端偏好保存校验则通过 <see cref="GetAuthoritativeModelPoolsAsync"/> 读取未折叠的完整权威目录，
    /// 确保仍有效的 fixed 选择继续规范化并保存为自身身份，不会因修改其他偏好而被永久改写为 stable。
    /// 不改变网关按显式 PublicId / Alias 的运行时点名解析，也不隐藏 Unavailable 故障模型。
    /// </summary>
    internal static List<AvailableModelPool> CollapseDuplicatePhysicalOfferings(
        IReadOnlyList<AvailableModelPool> pools, string modelType)
    {
        if (pools.Count <= 1) return pools.ToList();

        // 冲突身份与漂移的逻辑模型必须原样留给目录探针，不能被物理去重掩盖。
        var duplicateCodes = pools.GroupBy(p => p.Code?.Trim(), StringComparer.OrdinalIgnoreCase)
            .Where(g => g.Count() > 1).Select(g => g.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var owners = new Dictionary<string, List<AvailableModelPool>>(StringComparer.OrdinalIgnoreCase);
        void Remember(string key, AvailableModelPool pool)
        {
            if (!owners.TryGetValue(key, out var list)) owners[key] = list = [];
            list.Add(pool);
        }
        var foldedByOwner = new Dictionary<AvailableModelPool, List<AvailableModelPool>>(ReferenceEqualityComparer.Instance);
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
                    Remember(key, pool);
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
            if (duplicateCodes.Contains(pool.Code?.Trim())
                || pool.Models is [{ PlatformId: "logical-model" } member] && member.ModelId != pool.Code)
            {
                keptIds.Add(pool);
                continue;
            }
            var keys = ExtractPhysicalKeys(pool);
            // 按目标优先级寻找第一个等价的代表项。一个物理模型可以有多套不同的生图参数。
            var owner = keys.Where(owners.ContainsKey).SelectMany(k => owners[k])
                .FirstOrDefault(option => SameControls(option, pool, modelType));
            if (owner is not null)
            {
                if (!foldedByOwner.TryGetValue(owner, out var foldedList))
                {
                    foldedList = [];
                    foldedByOwner[owner] = foldedList;
                }
                foldedList.Add(pool);
                continue;
            }

            keptIds.Add(pool);
            foreach (var key in keys)
            {
                Remember(key, pool);
            }
        }

        var keptPools = pools.Where(keptIds.Contains).ToList();
        if (foldedByOwner.Count == 0) return keptPools;

        var claimedIds = new HashSet<string>(StringComparer.Ordinal);
        var claimedCodesAndAliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var kept in keptPools)
        {
            if (!string.IsNullOrWhiteSpace(kept.Id))
                claimedIds.Add(kept.Id.Trim());
            foreach (var legacyId in kept.LegacyPoolIds.Where(x => !string.IsNullOrWhiteSpace(x)))
                claimedIds.Add(legacyId.Trim());

            if (!string.IsNullOrWhiteSpace(kept.Code))
                claimedCodesAndAliases.Add(kept.Code.Trim());
            foreach (var alias in kept.Aliases.Where(x => !string.IsNullOrWhiteSpace(x)))
                claimedCodesAndAliases.Add(alias.Trim());
        }

        return keptPools
            .Select(owner => foldedByOwner.TryGetValue(owner, out var folded) && folded.Count > 0
                ? AbsorbFoldedIdentities(owner, folded, claimedIds, claimedCodesAndAliases)
                : owner)
            .ToList();
    }

    private static bool SameControls(AvailableModelPool owner, AvailableModelPool candidate, string modelType)
    {
        if (!string.Equals(modelType, ModelTypes.ImageGen, StringComparison.OrdinalIgnoreCase)
            || owner.Models is not [var a] || candidate.Models is not [var b])
            return true;
        var left = GatewayCapabilityContract.Normalize(modelType, owner.Capabilities);
        var right = GatewayCapabilityContract.Normalize(modelType, candidate.Capabilities);
        return left.Unknown.Count == 0 && right.Unknown.Count == 0
            && left.Canonical.ToHashSet(StringComparer.Ordinal).SetEquals(right.Canonical)
            && JsonNode.DeepEquals(JsonSerializer.SerializeToNode(a.ParameterCapabilities),
                JsonSerializer.SerializeToNode(b.ParameterCapabilities))
            && JsonNode.DeepEquals(JsonSerializer.SerializeToNode(a.ImageCapabilities),
                JsonSerializer.SerializeToNode(b.ImageCapabilities));
    }

    private static AvailableModelPool AbsorbFoldedIdentities(
        AvailableModelPool owner,
        IReadOnlyList<AvailableModelPool> folded,
        HashSet<string> claimedIds,
        HashSet<string> claimedCodesAndAliases)
    {
        var mergedLegacyIds = new List<string>();
        var seenLegacyIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var existing in owner.LegacyPoolIds.Where(x => !string.IsNullOrWhiteSpace(x)))
        {
            var trimmed = existing.Trim();
            if (seenLegacyIds.Add(trimmed))
                mergedLegacyIds.Add(trimmed);
        }

        var mergedAliases = new List<string>();
        var seenAliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var existing in owner.Aliases.Where(x => !string.IsNullOrWhiteSpace(x)))
        {
            var trimmed = existing.Trim();
            if (seenAliases.Add(trimmed))
                mergedAliases.Add(trimmed);
        }

        foreach (var dropped in folded)
        {
            IEnumerable<string?> candidateIds = [dropped.Id, .. dropped.LegacyPoolIds];
            foreach (var rawId in candidateIds)
            {
                var id = rawId?.Trim();
                if (string.IsNullOrEmpty(id) || !claimedIds.Add(id))
                    continue;
                if (seenLegacyIds.Add(id))
                    mergedLegacyIds.Add(id);
            }

            IEnumerable<string?> candidateAliases = [dropped.Code, .. dropped.Aliases];
            foreach (var rawAlias in candidateAliases)
            {
                var alias = rawAlias?.Trim();
                if (string.IsNullOrEmpty(alias) || !claimedCodesAndAliases.Add(alias))
                    continue;
                if (seenAliases.Add(alias))
                    mergedAliases.Add(alias);
            }
        }

        return new AvailableModelPool
        {
            Id = owner.Id ?? string.Empty,
            Name = owner.Name ?? string.Empty,
            Description = owner.Description,
            Code = owner.Code ?? string.Empty,
            IdentityKind = owner.IdentityKind,
            Aliases = mergedAliases,
            LegacyPoolIds = mergedLegacyIds,
            Priority = owner.Priority,
            ResolutionType = owner.ResolutionType,
            IsDedicated = owner.IsDedicated,
            IsDefault = owner.IsDefault,
            IsDefaultForType = owner.IsDefaultForType,
            Models = owner.Models,
            AverageDurationMs = owner.AverageDurationMs,
            RecentTenRequests = owner.RecentTenRequests,
            RecentTenSuccessRatePercent = owner.RecentTenSuccessRatePercent,
            Capabilities = owner.Capabilities,
        };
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
