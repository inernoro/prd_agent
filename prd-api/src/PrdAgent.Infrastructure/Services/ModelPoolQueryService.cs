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
        var options = string.Equals(modelType, ModelTypes.ImageGen, StringComparison.OrdinalIgnoreCase)
            ? SelectImageChoices(available)
            : available;
        return options
            .Select(pool => MapToResult(pool, modelType))
            .OrderByDescending(pool => pool.IsDefault)
            .ThenBy(pool => pool.Priority)
            .ThenBy(pool => pool.Code, StringComparer.Ordinal)
            .ToList();
    }

    // 只折叠本次调用方可见且能正常执行的等价生图选项。网关原目录、路由、半开资格不变。
    private static IEnumerable<AvailableModelPool> SelectImageChoices(List<AvailableModelPool> options)
    {
        // 删除选项不能把原有的公开号冲突或歧义偏好变成唯一匹配。
        var conflicts = options.SelectMany(x => x.Aliases.Append(x.Code)
                .Concat(x.LegacyPoolIds.Append(x.Id).SelectMany(id => new[] { id, "pool_" + id }))
                .Select(id => id?.Trim()).Distinct(StringComparer.OrdinalIgnoreCase))
            .GroupBy(id => id, StringComparer.OrdinalIgnoreCase).Where(group => group.Count() > 1)
            .Select(group => group.Key)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var group in options.GroupBy(ImageChoiceKey))
        {
            if (group.Key is null || group.Count() == 1)
            {
                foreach (var item in group) yield return item;
                continue;
            }

            // 不得把调用方默认偷换成另一公开号。无默认时优先健康项，顺序不依赖网关返回顺序。
            var ordered = group.OrderByDescending(x => x.IsDefault)
                .ThenByDescending(x => string.Equals(x.Models[0].HealthStatus,
                    nameof(ModelHealthStatus.Healthy), StringComparison.OrdinalIgnoreCase))
                .ThenByDescending(x => x.IsDefaultForType)
                .ThenByDescending(x => x.Aliases.Count != 0 || x.LegacyPoolIds.Count != 0)
                .ThenBy(x => x.Priority)
                .ThenBy(x => x.Code, StringComparer.Ordinal);
            // 共用当前线路不表示身份继承。不得给另一模型新增别名或挪动历史绑定。
            var controls = new List<PoolModelInfo>();
            foreach (var item in ordered)
            {
                if (item.IsDefault || item.IsDefaultForType
                    || item.Aliases.Count != 0 || item.LegacyPoolIds.Count != 0
                    || conflicts.Contains(item.Code.Trim()) || conflicts.Contains(item.Id.Trim())
                    || conflicts.Contains("pool_" + item.Id.Trim())
                    || !controls.Any(other => SameImageControls(item.Models[0], other)))
                {
                    controls.Add(item.Models[0]);
                    yield return item;
                }
            }
        }
    }

    // 同型号也可能由网关开放不同的尺寸或重绘参数。仅在实际出现重复项时比较完整快照。
    private static bool SameImageControls(PoolModelInfo left, PoolModelInfo right) =>
        JsonNode.DeepEquals(JsonSerializer.SerializeToNode(left.ParameterCapabilities),
            JsonSerializer.SerializeToNode(right.ParameterCapabilities))
        && JsonNode.DeepEquals(JsonSerializer.SerializeToNode(left.ImageCapabilities),
            JsonSerializer.SerializeToNode(right.ImageCapabilities));

    private static (string Platform, string Model, string Capabilities)? ImageChoiceKey(AvailableModelPool pool)
    {
        if (pool.ResolutionType != "LogicalModel" || string.IsNullOrWhiteSpace(pool.Code) || string.IsNullOrWhiteSpace(pool.Id)
            || pool.Models is not [{ PlatformId: "logical-model" } member]
            || member.ModelId != pool.Code || string.IsNullOrWhiteSpace(member.ActualPlatformId)
            || string.IsNullOrWhiteSpace(member.ActualModelId) || member.IsRecoveryProbeAvailable
            || (!string.Equals(member.HealthStatus, nameof(ModelHealthStatus.Healthy), StringComparison.OrdinalIgnoreCase)
                && !string.Equals(member.HealthStatus, nameof(ModelHealthStatus.Degraded), StringComparison.OrdinalIgnoreCase))
            || GatewayCapabilityIds.IsOperationOnly(pool.Code, pool.Capabilities))
            return null;

        var capabilities = GatewayCapabilityContract.Normalize(ModelTypes.ImageGen, pool.Capabilities);
        if (capabilities.Unknown.Count > 0) return null;
        return (member.ActualPlatformId.Trim().ToUpperInvariant(), member.ActualModelId.Trim().ToUpperInvariant(),
            string.Join(',', capabilities.Canonical.Order(StringComparer.Ordinal)));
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
