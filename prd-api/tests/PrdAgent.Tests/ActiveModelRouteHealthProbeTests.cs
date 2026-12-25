using MongoDB.Bson;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Tests;

public class ActiveModelRouteHealthProbeTests
{
    [Fact]
    public void Evaluate_PassesWhenAllBoundModelsHaveAtLeastOneAvailableRoute()
    {
        var models = new List<LogicalModelRouteItem>
        {
            new("m-chat", "gpt-6.3-astra", "chat", IsBusinessBound: true),
            new("m-img", "image-quality", "generation", IsBusinessBound: true),
            new("m-asr", "default-asr", "asr", IsBusinessBound: true),
            new("m-optional", "legacy-unbound-chat", "chat", IsBusinessBound: false),
        };
        var offerings = new List<OfferingRouteItem>
        {
            new("m-chat", ModelHealthStatus.Healthy),
            // 主线路熔断但备用线路健康，该在用逻辑模型整体仍可用
            new("m-img", ModelHealthStatus.Unavailable),
            new("m-img", ModelHealthStatus.Healthy),
            new("m-asr", ModelHealthStatus.Degraded),
            // 未绑定业务的游离模型即使不可用也不误报核心业务故障
            new("m-optional", ModelHealthStatus.Unavailable),
        };

        var result = ActiveModelRouteHealthProbe.Evaluate(models, offerings);

        Assert.Equal(0, result.FailureCount);
        Assert.Equal(3, result.ActiveModelCount);
        Assert.Equal(3, result.ModalityCount);
        Assert.Empty(result.Failures);
    }

    [Fact]
    public void Evaluate_FailsWhenBoundModelHasNoEnabledOrOnlyUnavailableOfferings()
    {
        var models = new List<LogicalModelRouteItem>
        {
            new("m-chat", "gpt-6.3-astra", "chat", IsBusinessBound: true),
            new("m-tts", "doubao-tts-2.0", "tts", IsBusinessBound: true),
            new("m-video", "default-video-gen", "video-gen", IsBusinessBound: true),
        };
        var offerings = new List<OfferingRouteItem>
        {
            new("m-chat", ModelHealthStatus.Healthy),
            new("m-tts", ModelHealthStatus.Unavailable),
        };

        var result = ActiveModelRouteHealthProbe.Evaluate(models, offerings);

        Assert.Equal(2, result.FailureCount);
        Assert.Contains("doubao-tts-2.0:ALL_OFFERINGS_UNAVAILABLE", result.Failures);
        Assert.Contains("default-video-gen:NO_ENABLED_OFFERING", result.Failures);
    }

    [Fact]
    public void Evaluate_ReturnsFailureSentinelWhenCatalogEmpty()
    {
        var result = ActiveModelRouteHealthProbe.Evaluate([], []);

        Assert.Equal(ActiveModelRouteHealthProbe.UnknownFailureSentinel, result.FailureCount);
        Assert.Contains("LOGICAL_CATALOG_EMPTY", result.Failures);
    }

    [Fact]
    public async Task CheckAsync_SingleFlightCachesConcurrentCallsWithoutFanOut()
    {
        var loaderCalls = 0;
        var now = new DateTime(2026, 12, 24, 0, 0, 0, DateTimeKind.Utc);
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var probe = new ActiveModelRouteHealthProbe(
            async ct =>
            {
                Interlocked.Increment(ref loaderCalls);
                await gate.Task.WaitAsync(ct);
                return (
                    [new LogicalModelRouteItem("m-1", "gpt-6.3-astra", "chat", true)],
                    [new OfferingRouteItem("m-1", ModelHealthStatus.Healthy)]);
            },
            () => now);

        var concurrentTasks = Enumerable.Range(0, 25)
            .Select(_ => probe.CheckAsync(TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(5)))
            .ToArray();

        gate.SetResult();
        var results = await Task.WhenAll(concurrentTasks);

        Assert.Equal(1, loaderCalls);
        Assert.All(results, r => Assert.Equal(0, r.FailureCount));

        // TTL 内再次并发请求仍命中缓存，零数据库与零上游开销
        now = now.AddSeconds(30);
        await probe.CheckAsync(TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(5));
        Assert.Equal(1, loaderCalls);

        // 超过 TTL 后才刷新下一份快照
        now = now.AddSeconds(31);
        await probe.CheckAsync(TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(5));
        Assert.Equal(2, loaderCalls);
    }

    [Fact]
    public async Task CheckAsync_ReturnsFailureSentinelWhenLoaderFails()
    {
        var probe = new ActiveModelRouteHealthProbe(
            _ => throw new TimeoutException("mongo timeout"));

        var result = await probe.CheckAsync(TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(1));

        Assert.Equal(ActiveModelRouteHealthProbe.UnknownFailureSentinel, result.FailureCount);
        Assert.Contains("PROBE_TIMEOUTEXCEPTION", result.Failures);
    }

    [Fact]
    public void Evaluate_And_TargetRoutable_RejectsDisabledPhysicalPlatformExchangeOrCatalogBlockedTarget()
    {
        var enabledModels = new Dictionary<string, BsonDocument>(StringComparer.Ordinal)
        {
            ["phys-ok"] = new()
            {
                { "_id", "phys-ok" },
                { "PlatformId", "plat-enabled" },
                { "ModelName", "unlisted-custom-model" },
                { "AllowedOutsideCatalog", true },
            },
            ["phys-disabled-platform"] = new()
            {
                { "_id", "phys-disabled-platform" },
                { "PlatformId", "plat-disabled" },
                { "ModelName", "gpt-4o" },
            },
            ["phys-catalog-blocked"] = new()
            {
                { "_id", "phys-catalog-blocked" },
                { "PlatformId", "plat-enabled" },
                { "ModelName", "unlisted-blocked-model" },
                { "AllowedOutsideCatalog", false },
            },
        };
        var enabledPlatforms = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "plat-enabled" };
        var enabledExchanges = new Dictionary<string, ModelExchange>(StringComparer.Ordinal)
        {
            ["ex-1"] = new()
            {
                Id = "ex-1",
                Enabled = true,
                Models =
                [
                    new ExchangeModel { ModelId = "alias-on", Enabled = true, AllowedOutsideCatalog = true },
                    new ExchangeModel { ModelId = "alias-off", Enabled = false, AllowedOutsideCatalog = true },
                ],
            },
        };
        var namedDocs = enabledModels.Values.ToList();

        Assert.True(ActiveModelRouteHealthProbe.IsOfferingTargetRoutable(
            new GatewayModelOffering { TargetKind = "model", TargetId = "phys-ok" },
            enabledModels, enabledPlatforms, enabledExchanges, namedDocs, catalogGateEnforces: true));

        // 物理模型缺失或已停用（不在 enabledModels 中）
        Assert.False(ActiveModelRouteHealthProbe.IsOfferingTargetRoutable(
            new GatewayModelOffering { TargetKind = "model", TargetId = "phys-missing" },
            enabledModels, enabledPlatforms, enabledExchanges, namedDocs, catalogGateEnforces: true));

        // 物理模型启用但所属平台已停用
        Assert.False(ActiveModelRouteHealthProbe.IsOfferingTargetRoutable(
            new GatewayModelOffering { TargetKind = "model", TargetId = "phys-disabled-platform" },
            enabledModels, enabledPlatforms, enabledExchanges, namedDocs, catalogGateEnforces: true));

        // 物理模型与平台启用，但名录外且未盖放行戳
        Assert.False(ActiveModelRouteHealthProbe.IsOfferingTargetRoutable(
            new GatewayModelOffering { TargetKind = "model", TargetId = "phys-catalog-blocked" },
            enabledModels, enabledPlatforms, enabledExchanges, namedDocs, catalogGateEnforces: true));

        // Exchange 启用且别名启用
        Assert.True(ActiveModelRouteHealthProbe.IsOfferingTargetRoutable(
            new GatewayModelOffering { TargetKind = "exchange", TargetId = "ex-1", UpstreamModelId = "alias-on" },
            enabledModels, enabledPlatforms, enabledExchanges, namedDocs, catalogGateEnforces: true));

        // Exchange 整体启用但目标别名已单独停用
        Assert.False(ActiveModelRouteHealthProbe.IsOfferingTargetRoutable(
            new GatewayModelOffering { TargetKind = "exchange", TargetId = "ex-1", UpstreamModelId = "alias-off" },
            enabledModels, enabledPlatforms, enabledExchanges, namedDocs, catalogGateEnforces: true));

        // Evaluate 对目标不可路由的 Healthy Offering 必须判定失败（ALL_TARGETS_UNROUTABLE）
        var evaluated = ActiveModelRouteHealthProbe.Evaluate(
            [new LogicalModelRouteItem("m-broken-target", "default-chat-curated", "chat", IsBusinessBound: true)],
            [new OfferingRouteItem("m-broken-target", ModelHealthStatus.Healthy, TargetRoutable: false)]);
        Assert.Equal(1, evaluated.FailureCount);
        Assert.Contains("default-chat-curated:ALL_TARGETS_UNROUTABLE", evaluated.Failures);
    }

    [Fact]
    public void MapLogicalModels_HandlesMissingOrNullCallerListsWithoutServerProjection()
    {
        var mapped = ActiveModelRouteHealthProbe.MapLogicalModels(
        [
            new GatewayLogicalModel
            {
                Id = "legacy-doc",
                PublicId = "legacy-unbound",
                ModelType = "chat",
                IsDefaultForType = false,
                DefaultForAppCallerCodes = null!,
                AllowedAppCallerCodes = null!,
            },
            new GatewayLogicalModel
            {
                Id = "bound-doc",
                PublicId = "image-quality",
                ModelType = "generation",
                IsDefaultForType = false,
                DefaultForAppCallerCodes = null!,
                AllowedAppCallerCodes = ["literary-agent.illustration.text2img::generation"],
            },
        ]);

        Assert.Equal(2, mapped.Count);
        Assert.False(mapped[0].IsBusinessBound);
        Assert.True(mapped[1].IsBusinessBound);
    }
}
